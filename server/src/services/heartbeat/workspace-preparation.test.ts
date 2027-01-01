import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { preparePluginWorkspace, removePluginWorkspace } from "../plugin-workspaces.js";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, PluginWorkspaceOperationError, workspaceOperationErrorData } from "@paperclipai/plugin-sdk";
import { inspectPluginWorkspaceForFinalization } from "../native-runtime/native-plugin-workspace-finalization.js";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile, access, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { captureDirectorySnapshot, directorySnapshotSha256, serializeDirectorySnapshot } from "@paperclipai/adapter-utils/workspace-restore-merge";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { agentWakeupRequests, heartbeatRunEvents, companyObservability, issueRecoveryActions, agents, authUsers, companyMemberships, companies, createDb, applyPendingMigrations, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, environmentLeases, environments, executionWorkspaces, executionWorkspaceRepositoryAccess, heartbeatRuns, issues, issueAccessGrants, nativeRunFinalizations, plugins, projects, projectWorkspaces, workspaceOperations, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { heartbeatService } from "../heartbeat.js";
import { registerServerAdapter, getServerAdapter, type AdapterExecutionContext } from "../../adapters/index.js";
import { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { environmentService } from "../environments.js";
import { buildEnvironmentLeaseContext } from "../environment-runtime.js";
import { callWorkspaceProvider, finalizePluginWorkspace, resolvePluginWorkspaceFinalization } from "../plugin-workspaces.js";
import { executionWorkspaceService, toExecutionWorkspace } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { workspaceOperationService } from "../workspace-operations.js";
import { nativeWorkspaceSyncInternals, prepareNativeWorkspaceSync } from "../native-runtime/native-workspace-sync.js";
import { createHeartbeatWorkspaceResolver, prepareProjectRepositoryWorkspaces, resolveExecutionWorkspaceReuseRequestForIssue } from "./workspaces.js";
import { RetryWorkspaceRefused, prepareHeartbeatWorkspace, type HeartbeatWorkspacePreparationInput } from "./workspace-preparation.js";
import { buildNativeExecutionInput } from "../native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../native-runtime/runtime-context.test-fixture.js";
import * as managedRepositoryCheckout from "../managed-repository-checkout.js";
import * as freshWorkspaceSeed from "../fresh-workspace-seed.js";
import { requestTaskRetry } from "../task-retry.js";
import { readFreshWorkspaceReadiness } from "../fresh-workspace-continuation.js";
import { createSystemRecovery } from "../system-recovery-state.js";
import { isolatedRemoteSourcePath } from "../isolated-remote-workspace-source.js";
import { cleanupExecutionWorkspaceArtifacts } from "../workspace-runtime.js";
import { buildProjectMentionHref, readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import { migrateRemoteWorkspace } from "../remote-workspace-migration.js";
import { trace } from "@opentelemetry/api";
import { effectiveProjectWorkspacePolicy } from "../project-workspace-provider.js";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { resolveExecutionWorkspaceMode, buildExecutionWorkspaceAdapterConfig } from "../execution-workspace-policy.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { selectHeartbeatEnvironment } from "./environment-selection.js";
import * as environmentExecutionTarget from "../environment-execution-target.js";
import { assertNativeSessionPreparationAuthority } from "../native-runtime/native-execution-lease.js";
import { NativeExecutionContext } from "../native-runtime/native-execution-context.js";
import { currentNativeControllerIdentity } from "../native-runtime/native-restart-recovery.js";
import { projectService } from "../projects.js";
import { WORKSPACE_BUSY_HOLDER_STALE_AFTER_MS, WorkspaceBusyDeferral } from "./retries.js";
import { withWorkspaceSourceLocks } from "../workspace-source-lock.js";
import { resolveManagedProjectWorkspaceDir } from "../../home-paths.js";

const execFile = promisify(execFileCallback);
import {
  configureRemotePersistence,
  database,
  db,
  externalDatabaseUrl,
  fixture,
  home,
  leases,
  persistRecoveryInput,
  readIssue,
  readRun,
  reuse,
  support,
  useWorkspacePreparationHarness,
} from "./__tests__/workspace-preparation-harness.js";

describe.skipIf(!support.supported && !externalDatabaseUrl)("heartbeat workspace preparation boundary", () => {
  useWorkspacePreparationHarness();

  it("waits for the actual managed project source fence before admitting a new issue", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId, projectId = f.issue.projectId!;
    const cwd = resolveManagedProjectWorkspaceDir({ companyId, projectId });
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "legacy.txt"), "legacy bytes remain unchanged\n");
    await db.update(projectWorkspaces).set({ cwd, repoUrl: null })
      .where(eq(projectWorkspaces.id, f.issue.projectWorkspaceId!));
    let entered!: () => void, release!: () => void, prepared = false;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const owner = withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => { entered(); await pending; });
    await started;
    const preparation = prepareHeartbeatWorkspace(db, f.input).then(value => { prepared = true; return value; });
    try {
      await vi.waitFor(async () => {
        const rows = await db.execute(sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`);
        expect(rows[0].n).toBeGreaterThan(0);
      });
      expect(prepared).toBe(false);
      expect(await readFile(join(cwd, "legacy.txt"), "utf8")).toBe("legacy bytes remain unchanged\n");
    } finally { release(); await owner; }
    await expect(preparation).resolves.toMatchObject({ executionWorkspace: expect.objectContaining({ cwd }) });
    expect(prepared).toBe(true);
  });
  it.each([false, true])("places Cursor Cloud in its provider API without a Computer under managed-only policy (ephemeral: %s)", async ephemeral => {
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", String(ephemeral));
    const { input, source, issue, run } = await fixture();
    input.agent = { ...input.agent, adapterType: "paperclip_runner", adapterConfig: {
      provider: "cursor_cloud", model: "caller-model", repoUrl: "https://github.com/example/qualification",
    } };
    await db.update(agents).set({ adapterType: input.agent.adapterType, adapterConfig: input.agent.adapterConfig }).where(eq(agents.id, input.agent.id));
    const settingsBefore = await instanceSettingsService(db).get();
    try {
      await instanceSettingsService(db).updateExperimental({ enableManagedSandboxOnly: true, enableNativeRunner: true });
      const selectionInput = {
        run: input.run, agent: input.agent,
        task: { issueRef: issue, issueContext: issue, issueId: issue.id, context: input.task.context,
          executionProjectId: issue.projectId, workspaceProjectContext: { hasWorkspace: true }, boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: true, taskWorkspaceIntent: null, responsibleUserId: null },
        policy: { ...input.policy }, config: { config: input.agent.adapterConfig, sourceWorkspaceConfig: input.agent.adapterConfig, issueAssigneeOverrides: null },
        services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
          instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: async () => null, findExecutionWorkspaceHolder: async () => null },
      };
      const selection = await selectHeartbeatEnvironment(db, selectionInput);
      expect(selection).toMatchObject({ providerApiPlacement: { kind: "provider_api", provider: "cursor_cloud", controller: "paperclip" },
        selectedEnvironmentId: null, selectedEnvironmentForConfig: null, executionPolicy: { managedSandboxOnly: true } });
      input.environment = { ...input.environment, selectedEnvironmentId: selection.selectedEnvironmentId,
        selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig, environmentResolution: selection.environmentResolution,
        resolvedInstanceSettings: selection.resolvedInstanceSettings };
      input.policy.executionPolicy = selection.executionPolicy;
      const acquire = vi.spyOn(input.services.envOrchestrator, "acquireForRun");
      const realize = vi.spyOn(input.services.envOrchestrator, "realizeForRun");
      const resolveWorkspace = vi.spyOn(input.services, "resolveWorkspaceForRun");
      const result = await prepareHeartbeatWorkspace(db, input);
      expect(result).toMatchObject({ selectedEnvironment: null, activeEnvironmentLease: null, executionTarget: null,
        persistedExecutionWorkspace: null, projectRepositoryPaths: [], hostExecutionWorkspaceConfig: {}, skipHostProvision: true });
      expect(result.executionWorkspace.cwd).toContain(`/cursor-cloud-controllers/${input.agent.companyId}/${input.agent.id}/${issue.id}`);
      expect(result.executionWorkspace).toMatchObject({ projectId: null, repoUrl: null, repoRef: null, created: false });
      expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
      expect(acquire).not.toHaveBeenCalled(); expect(realize).not.toHaveBeenCalled(); expect(resolveWorkspace).not.toHaveBeenCalled();
      expect(await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, run.id))).toEqual([]);
      expect(await db.select().from(executionWorkspaces)).toEqual([]);
      expect((await instanceSettingsService(db).getExperimental()).enableManagedSandboxOnly).toBe(true);
      await instanceSettingsService(db).updateGeneral({ executionMode: "kubernetes" });
      await expect(selectHeartbeatEnvironment(db, selectionInput)).rejects.toMatchObject({ status: 422,
        details: { code: "provider_api_kubernetes_execution_unsupported" } });
    } finally {
      await instanceSettingsService(db).updateGeneral({ executionMode: settingsBefore.general.executionMode ?? "any" });
      await instanceSettingsService(db).updateExperimental({
        enableManagedSandboxOnly: settingsBefore.experimental.enableManagedSandboxOnly,
        enableNativeRunner: settingsBefore.experimental.enableNativeRunner,
      });
    }
  });
  it("keeps an outbound-only adapter on local under managed-sandbox-only with no sandbox, without refusing it", async () => {
    const { input, issue } = await fixture();
    input.agent = { ...input.agent, adapterType: "http", adapterConfig: {} };
    await db.update(agents).set({ adapterType: input.agent.adapterType, adapterConfig: input.agent.adapterConfig }).where(eq(agents.id, input.agent.id));
    const settingsBefore = await instanceSettingsService(db).get();
    try {
      await instanceSettingsService(db).updateExperimental({ enableManagedSandboxOnly: true, enableNativeRunner: true });
      const selectionInput = {
        run: input.run, agent: input.agent,
        task: { issueRef: issue, issueContext: issue, issueId: issue.id, context: input.task.context,
          executionProjectId: issue.projectId, workspaceProjectContext: { hasWorkspace: true }, boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: true, taskWorkspaceIntent: null, responsibleUserId: null },
        policy: { ...input.policy }, config: { config: input.agent.adapterConfig, sourceWorkspaceConfig: input.agent.adapterConfig, issueAssigneeOverrides: null },
        services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
          instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: async () => null, findExecutionWorkspaceHolder: async () => null },
      };
      const selection = await selectHeartbeatEnvironment(db, selectionInput);
      expect(selection.selectedEnvironmentId).toBe(input.environment.localEnvironment.id);
      expect(selection.executionPolicy).toMatchObject({ managedSandboxOnly: true });
      input.environment = { ...input.environment, selectedEnvironmentId: selection.selectedEnvironmentId,
        selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig, environmentResolution: selection.environmentResolution,
        resolvedInstanceSettings: selection.resolvedInstanceSettings };
      input.policy.executionPolicy = selection.executionPolicy;
      const result = await prepareHeartbeatWorkspace(db, input);
      expect(result.executionTarget?.kind).toBe("local");
    } finally {
      await instanceSettingsService(db).updateExperimental({
        enableManagedSandboxOnly: settingsBefore.experimental.enableManagedSandboxOnly,
        enableNativeRunner: settingsBefore.experimental.enableNativeRunner,
      });
    }
  });

  it.each(["unconfigured", "operator-disabled"] as const)("auto-enrollment keeps %s native sandboxes on their existing host path", async mode => {
    const { input, source, envOrchestrator } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    if (mode === "operator-disabled") {
      configureRemotePersistence();
      input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = false;
    } else {
      Object.assign(process.env, { DATABASE_URL: database.connectionString, PAPERCLIP_STORAGE_PROVIDER: "local_disk" });
    }
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("host authority retained"));
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("host authority retained");
    expect(resolve).toHaveBeenCalledOnce(); expect(acquire).not.toHaveBeenCalled();
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
  });

  it("auto-enrollment preserves an existing host workspace even when persistence is ready", async () => {
    const { input, source, issue, envOrchestrator } = await fixture();
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Existing host workspace", cwd: source, providerType: "local_fs", strategyType: "project_primary",
      mode: "shared_workspace", status: "active" }).returning();
    await writeFile(join(source, "unpublished.txt"), "keep existing work\n");
    await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.requestedShouldReuseExisting = true;
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    configureRemotePersistence();
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("host authority retained"));
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("host authority retained");
    expect(resolve).toHaveBeenCalledOnce(); expect(acquire).not.toHaveBeenCalled();
    expect(await readFile(join(source, "unpublished.txt"), "utf8")).toBe("keep existing work\n");
    expect((await db.select().from(executionWorkspaces))[0]?.metadata?.remoteWorkspace).toBeUndefined();
  });

  it("names a remote-storage workspace that the agent's environment cannot use as an owner configuration gap", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    const remoteWorkspace = { schema: "paperclip.remote-workspace.v1", epoch: 3, snapshotId: randomUUID(),
      source: { kind: "empty" }, location: null, writerRunId: null, dirty: false };
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Saved sandbox workspace", cwd: null, providerType: "cloud_sandbox", strategyType: "git_worktree",
      mode: "isolated_workspace", status: "active", metadata: { remoteWorkspace } }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.requestedShouldReuseExisting = true;
    input.agent.adapterType = "paperclip_runner";
    const computer = { ...input.environment.localEnvironment, id: randomUUID(), name: "Agent Computer",
      driver: "plugin" as const, config: { pluginKey: "agent-computers", driverKey: "tasks", driverConfig: {} } };
    input.environment.selectedEnvironmentId = computer.id;
    input.environment.selectedEnvironmentForConfig = computer;
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      name: "ConfigurationIncompleteFailure",
      code: "configuration_incomplete",
      message: `This task's saved workspace is kept in remote workspace storage, which the environment "Agent Computer" cannot use. `
        + "Only a Paperclip Runner agent in a sandbox environment, or a supported agent in an SSH environment, can continue it.",
      resultJson: {
        configurationIncomplete: {
          reason: "remote_workspace_environment_incompatible",
          companyId: issue.companyId,
          agentId: input.agent.id,
          issueId: issue.id,
          executionWorkspaceId: workspace.id,
          environmentId: computer.id,
          environmentDriver: "plugin",
          adapterType: "paperclip_runner",
          fingerprint: `remote_workspace_environment:${workspace.id}:${computer.id}`,
          actionUrl: `/agents/${input.agent.id}/runtime`,
        },
      },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    const [unchanged] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    expect(unchanged?.metadata).toEqual(workspace.metadata);
    expect(unchanged?.metadata?.remoteWorkspace).toEqual(remoteWorkspace);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(workspace.id);
  });

  // Staging PAPERCLIP-BACKEND-D6: a project task's agent-computer workspace was
  // saved by another agent on its own computer, and a board user assigned the
  // task to an agent on a different computer.
  it("names a plugin workspace saved in another environment as an owner configuration gap", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    const pluginKey = "agent-computers";
    const savedEnvironmentId = randomUUID();
    const savedByAgentId = randomUUID();
    const owner = { agentId: savedByAgentId, environmentId: savedEnvironmentId, pluginKey, driverKey: "tasks" };
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Saved computer workspace", cwd: `/workspaces/${issue.projectWorkspaceId}`, providerType: "adapter_managed",
      strategyType: "project_primary", mode: "isolated_workspace", status: "active",
      metadata: { runnerTaskWorkspaceOwner: owner } }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: workspace.id };
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.requestedShouldReuseExisting = true;
    input.agent.adapterType = "paperclip_runner";
    const computer = { ...input.environment.localEnvironment, id: randomUUID(), name: "Second Computer",
      driver: "plugin" as const, config: { pluginKey, driverKey: "tasks", driverConfig: {} } };
    input.environment.selectedEnvironmentId = computer.id;
    input.environment.selectedEnvironmentForConfig = computer;
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      name: "ConfigurationIncompleteFailure",
      code: "configuration_incomplete",
      message: `This task's saved workspace is kept in another environment, which the environment "Second Computer" cannot use.`,
      resultJson: {
        configurationIncomplete: {
          reason: "retained_workspace_environment_incompatible",
          companyId: issue.companyId,
          agentId: input.agent.id,
          issueId: issue.id,
          executionWorkspaceId: workspace.id,
          environmentId: computer.id,
          environmentDriver: "plugin",
          adapterType: "paperclip_runner",
          retainedEnvironmentId: savedEnvironmentId,
          retainedByAnotherAgent: true,
          fingerprint: `retained_workspace_environment:${workspace.id}:${computer.id}`,
          actionUrl: `/agents/${input.agent.id}/runtime`,
        },
      },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    const [unchanged] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    expect(unchanged).toMatchObject({ status: "active", metadata: { runnerTaskWorkspaceOwner: owner } });
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(workspace.id);

    // An explicit workspace choice or a recovery bound to this workspace keeps
    // the ownership refusal: those runs are not an ordinary owner repair.
    input.task.workspaceSelection = { version: 1, source: "explicit", selection: { kind: "existing", workspaceId: workspace.id } };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { reason: "plugin_workspace_owner_mismatch" },
    });
    input.task.workspaceSelection = null;
    input.reuse.nativeRecoveryExecutionWorkspaceId = workspace.id;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { reason: "plugin_workspace_owner_mismatch" },
    });
    input.reuse.nativeRecoveryExecutionWorkspaceId = null;
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([
    { status: "archived", storageEnabled: true },
    { status: "cleanup_failed", storageEnabled: true },
    { status: "archived", storageEnabled: false },
  ] as const)("starts a new remote workspace for a task whose own saved remote workspace is $status (new-task remote storage: $storageEnabled)", async ({ status, storageEnabled }) => {
    const { input, source, issue, envOrchestrator } = await fixture(true);
    // The task already uses remote storage, so it stays there even when the
    // instance no longer enrolls new tasks.
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = storageEnabled;
    const [savedEnvironment] = await db.insert(environments).values({ name: `Remote ${randomUUID()}`,
      driver: "sandbox", status: "active", config: { provider: "daytona" } }).returning();
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, input.agent.id));
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(savedEnvironment.id);
    input.environment.selectedEnvironmentId = savedEnvironment.id;
    await db.update(projectWorkspaces).set({ cwd: null, sourceType: "git", repoUrl: "https://github.com/example/remote.git", repoRef: "main" })
      .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    await rm(source, { recursive: true });
    // A task workspace archived by hand (no terminal-cleanup reason) and later
    // imported into remote storage. Its saved snapshot must stay untouched.
    const remoteWorkspace = { schema: "paperclip.remote-workspace.v1", epoch: 1, snapshotId: randomUUID(),
      source: { kind: "git", repoUrl: "https://github.com/example/remote.git", ref: "0123456789abcdef0123456789abcdef01234567",
        branchName: "test-WSP-1" }, location: null, writerRunId: null, dirty: false };
    const [retired] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Retired sandbox workspace", cwd: `/workspaces/${randomUUID()}`, providerType: "cloud_sandbox", strategyType: "git_worktree",
      mode: "isolated_workspace", status, closedAt: new Date(), cleanupReason: null, metadata: { remoteWorkspace } }).returning();
    const [boundIssue] = await db.update(issues).set({ executionWorkspaceId: retired.id, executionWorkspacePreference: "reuse_existing" })
      .where(eq(issues.id, issue.id)).returning();
    input.task.issueRef = boundIssue;
    input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({ issueExecutionWorkspaceId: retired.id,
      issueExecutionWorkspacePreference: "reuse_existing", existingExecutionWorkspaceStatus: status });
    input.reuse.requestedShouldReuseExisting = input.reuse.workspaceReuseRequest.requestedShouldReuseExisting;
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(retired);
    input.reuse.reusableExistingExecutionWorkspace = input.reuse.workspaceReuseRequest.existingExecutionWorkspaceAvailable
      ? toExecutionWorkspace(retired) : null;
    let acquiredWorkspaceId: string | null = null;
    vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      acquiredWorkspaceId = args.persistedExecutionWorkspace?.id ?? null;
      throw new Error("reached remote acquisition");
    });
    configureRemotePersistence();
    process.env.PAPERCLIP_EPHEMERAL_SERVER = storageEnabled ? "true" : "false";

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached remote acquisition");

    expect(acquiredWorkspaceId).not.toBeNull();
    expect(acquiredWorkspaceId).not.toBe(retired.id);
    const [replacement] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, acquiredWorkspaceId!));
    expect(replacement).toMatchObject({ sourceIssueId: issue.id, status: "active", providerType: "cloud_sandbox", mode: "isolated_workspace" });
    expect(replacement.metadata?.remoteWorkspace).toMatchObject({ epoch: 1, snapshotId: null, writerRunId: input.run.id,
      source: { kind: "git", repoUrl: "https://github.com/example/remote.git", ref: "main", branchName: "test-WSP-1" } });
    expect(await readIssue(issue.id)).toMatchObject({ executionWorkspaceId: replacement.id,
      workspaceBindingRevision: boundIssue.workspaceBindingRevision + 1 });
    const [unchanged] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, retired.id));
    expect(unchanged).toMatchObject({ status, cleanupReason: null, metadata: retired.metadata });
  });

  it("keeps refusing a native recovery bound to a task workspace that was archived", async () => {
    const { input, issue } = await fixture(true);
    const [savedEnvironment] = await db.insert(environments).values({ name: `Remote ${randomUUID()}`,
      driver: "sandbox", status: "active", config: { provider: "daytona" } }).returning();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(savedEnvironment.id);
    input.environment.selectedEnvironmentId = savedEnvironment.id;
    const remoteWorkspace = { schema: "paperclip.remote-workspace.v1", epoch: 1, snapshotId: randomUUID(),
      source: { kind: "empty" }, location: null, writerRunId: null, dirty: false };
    const [retired] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Retired sandbox workspace", cwd: `/workspaces/${randomUUID()}`, providerType: "cloud_sandbox", strategyType: "git_worktree",
      mode: "isolated_workspace", status: "archived", closedAt: new Date(), metadata: { remoteWorkspace } }).returning();
    await db.update(issues).set({ executionWorkspaceId: retired.id, executionWorkspacePreference: "reuse_existing" })
      .where(eq(issues.id, issue.id));
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(retired);
    input.reuse.nativeRecoveryExecutionWorkspaceId = retired.id;
    configureRemotePersistence();

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ status: 409,
      details: { code: "remote_workspace_retired" } });
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(retired.id);
    expect(await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
      .where(eq(executionWorkspaces.sourceIssueId, issue.id))).toHaveLength(1);
  });

  it.each([
    { kind: "empty", repoUrl: null, branchMode: null, fresh: false, strategyChange: false, ephemeral: true },
    { kind: "git", repoUrl: "https://github.com/example/remote.git", branchMode: null, fresh: false, strategyChange: false },
    { kind: "git", repoUrl: "ssh://git@github.com/example/remote.git", branchMode: null, fresh: false, strategyChange: false },
    { kind: "git", repoUrl: "git@github.com:example/remote.git", branchMode: null, fresh: false, strategyChange: false },
    { kind: "git", repoUrl: "https://github.com/example/remote.git", branchMode: "existing", fresh: false, strategyChange: false },
    { kind: "git", repoUrl: "https://github.com/example/remote.git", branchMode: "create", fresh: false, strategyChange: false },
    { kind: "git", repoUrl: "https://github.com/example/remote.git", branchMode: "create", fresh: true, strategyChange: false },
    { kind: "git", repoUrl: "https://github.com/example/remote.git", branchMode: "create", fresh: true, strategyChange: true },
  ] as const)("reserves a $kind remote workspace ($repoUrl, branch: $branchMode, fresh: $fresh, strategy change: $strategyChange) without materializing a controller checkout", async (scenario) => {
    const { kind, repoUrl, branchMode, fresh, strategyChange } = scenario;
    const { input, source, issue, envOrchestrator } = await fixture();
    const [savedEnvironment] = await db.insert(environments).values({ name: `Remote ${randomUUID()}`,
      driver: "sandbox", status: "active", config: { provider: "daytona" } }).returning();
    const environment = { ...input.environment.localEnvironment, id: savedEnvironment.id,
      driver: "sandbox" as const, config: { provider: "daytona" } };
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, input.agent.id));
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(environment.id);
    input.environment.selectedEnvironmentId = environment.id;
    expect(input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled).toBe(true);
    input.policy.requestedExecutionWorkspaceMode = "agent_default";
    input.policy.useIsolatedTaskDirectory = kind === "empty";
    if (branchMode) {
      input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
      input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
      input.config.mergedConfig = strategyChange ? { workspaceStrategy: { type: "project_primary" } } : { workspaceStrategy: { type: "git_worktree", baseRef: "main",
        ...(branchMode === "existing" ? { existingBranch: "feature/diverged" } : { branchTemplate: "test-{{issue.identifier}}" }) } };
    }
    if (kind === "git") {
      await db.update(projectWorkspaces).set({ cwd: null, sourceType: "git", repoUrl, repoRef: "main" })
        .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    }
    if (fresh) {
      const sourceRunId = randomUUID(), retryIntentId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: issue.companyId, agentId: input.agent.id,
        issueId: issue.id, status: "failed", finishedAt: new Date() });
      await db.insert(agentWakeupRequests).values({ id: retryIntentId, companyId: issue.companyId,
        agentId: input.agent.id, reason: "task_retry", source: "on_demand", status: "coalesced", runId: input.run.id,
        payload: { issueId: issue.id } });
      const readiness = { mode: "fresh_isolated_workspace" as const, retryIntentId, sourceRunId, retainedSourceIds: [] };
      await db.insert(issueRecoveryActions).values({ companyId: issue.companyId, sourceIssueId: issue.id,
        kind: "active_run_watchdog", status: "resolved", ownerType: "system", nextAction: "Synthetic committed fresh attempt",
        cause: "native_continuation_requires_reconciliation", fingerprint: randomUUID(), evidence: { runId: sourceRunId,
          explicitUserContinuation: { runId: input.run.id, readiness }, systemRecovery: {
            ...createSystemRecovery(sourceRunId, retryIntentId), state: "exhausted", freshAttemptRunId: input.run.id,
          } } });
      input.task.freshWorkspace = await readFreshWorkspaceReadiness(db, input.run);
      expect(input.task.freshWorkspace).toEqual(readiness);
    }
    await rm(source, { recursive: true });
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("host source resolver called"));
    const hostSeed = vi.spyOn(freshWorkspaceSeed, "materializeFreshWorkspaceSeed");
    const repositoryPreparation = vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission");
    vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      expect(args.persistedExecutionWorkspace).toMatchObject({ providerType: "cloud_sandbox" });
      expect(args.persistedExecutionWorkspace).toMatchObject({ cwd: expect.stringMatching(/^\/workspaces\//) });
      throw new Error("reached remote acquisition");
    });
    const configured = { DATABASE_URL: database.connectionString, PAPERCLIP_STORAGE_PROVIDER: "s3",
      PAPERCLIP_SECRETS_MASTER_KEY: "remote-workspace-preparation-fixture",
      PAPERCLIP_EPHEMERAL_SERVER: "ephemeral" in scenario ? "true" : "false" };
    const previous = new Map(Object.keys(configured).map(key => [key, process.env[key]]));
    Object.assign(process.env, configured);
    try {
      // Fresh runs are still marked legacy until the runtime selector owns promotion.
      expect(input.run.runtimeMode).toBe("legacy");
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached remote acquisition");
      expect(resolve).not.toHaveBeenCalled();
      expect(repositoryPreparation).not.toHaveBeenCalled();
      expect(hostSeed).not.toHaveBeenCalled();
      const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.sourceIssueId, issue.id));
      expect(workspace.mode).toBe(branchMode ? "isolated_workspace" : "shared_workspace");
      expect(workspace.metadata?.remoteWorkspace).toMatchObject({ source: { kind }, writerRunId: input.run.id });
      if (branchMode) expect(workspace.metadata?.remoteWorkspace).toMatchObject({ source: {
        ref: "main", branchMode,
        ...(strategyChange ? {} : { branchName: branchMode === "existing" ? "feature/diverged" : "test-WSP-1" }),
      } });
      await expect(access(workspace.cwd!)).rejects.toThrow();
      if ((fresh || strategyChange) && branchMode === "create") {
        expect(workspace.strategyType).toBe("git_worktree");
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
          .where(eq(heartbeatRuns.id, input.run.id));
        const [saved] = await db.update(executionWorkspaces).set({ metadata: {
          ...workspace.metadata,
          remoteWorkspace: { ...workspace.metadata!.remoteWorkspace as object, writerRunId: null, dirty: false },
        } }).where(eq(executionWorkspaces.id, workspace.id)).returning();
        const [nextRun] = await db.insert(heartbeatRuns).values({ companyId: issue.companyId,
          agentId: input.agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
        input.run = nextRun;
        input.task.freshWorkspace = null;
        input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: saved.id, executionWorkspacePreference: "reuse_existing" };
        input.reuse.existingExecutionWorkspace = toExecutionWorkspace(saved);
        input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(saved);
        input.reuse.requestedShouldReuseExisting = true;
        input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
          issueExecutionWorkspaceId: saved.id, issueExecutionWorkspacePreference: "reuse_existing", existingExecutionWorkspaceStatus: "active",
        });
        if (strategyChange) input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree" } };
        await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached remote acquisition");
        const operations = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, nextRun.id));
        const freshness = operations.filter(operation => operation.phase === "workspace_config_freshness");
        if (strategyChange) {
          expect(freshness).toHaveLength(1);
          expect(freshness[0].metadata).toMatchObject({ action: "replace", changedCategories: ["strategy"] });
        } else expect(freshness).toEqual([]);
        const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, saved.id));
        expect(retained.id).toBe(workspace.id);
        expect(retained.metadata?.configFingerprint).toMatchObject({
          workspaceHash: (saved.metadata?.configFingerprint as { workspaceHash: string }).workspaceHash,
        });
        if (!strategyChange) expect((retained.metadata?.configFingerprint as { lastEvaluatedAt: string }).lastEvaluatedAt)
          .not.toBe((saved.metadata?.configFingerprint as { lastEvaluatedAt: string }).lastEvaluatedAt);
        expect(retained.metadata?.remoteWorkspace).toMatchObject({ writerRunId: nextRun.id });
      }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it.each(["recovery_action", "user_retry"] as const)("keeps the admitted remote workspace when the same native Retry run restarts (%s)", async receiptKind => {
    const { input, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.policy.requestedExecutionWorkspaceMode = "agent_default";
    input.policy.useIsolatedTaskDirectory = true;
    const reached = new Error("Reached the admitted remote lease");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    const bound = await readIssue(issue.id);
    const [original] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, bound.executionWorkspaceId!));
    const location = { environmentId: input.environment.selectedEnvironmentId!, leaseId: randomUUID(),
      providerLeaseId: randomUUID(), remoteCwd: original.cwd! };
    const authority = readRemoteWorkspaceAuthority(original.metadata)!;
    const [admitted] = await db.update(executionWorkspaces).set({ metadata: { ...original.metadata,
      remoteWorkspace: { ...authority, location } } }).where(eq(executionWorkspaces.id, original.id)).returning();
    await persistRecoveryInput(input, admitted.id, location.remoteCwd);
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(admitted);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(admitted);
    input.reuse.nativeRecoveryExecutionWorkspaceId = admitted.id;
    input.reuse.requestedShouldReuseExisting = true;
    input.task.issueRef = bound;
    input.reuse.runOptions.nativeRestartRecovery = { kind: "reattach_remote_runner", runId: input.run.id,
      leaseOwner: "replacement-controller", controllerGeneration: 2, providerAttempt: 1,
      restartKind: "hard", recoveryRequestId: null,
      remote: { providerLeaseId: location.providerLeaseId, remoteCwd: location.remoteCwd } };
    const controller = await currentNativeControllerIdentity();
    await db.insert(nativeRunFinalizations).values({ runId: input.run.id, companyId: issue.companyId,
      issueId: issue.id, phase: "preparing", attempt: 1, controllerGeneration: 2,
      leaseOwner: "replacement-controller", leaseExpiresAt: new Date(Date.now() + 300_000),
      controllerBootId: controller.bootId, controllerPid: controller.pid,
      controllerProcessStartedAt: controller.processStartedAt });
    const sourceRunId = randomUUID(), retryIntentId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: issue.companyId,
      agentId: input.agent.id, issueId: issue.id, status: "failed", finishedAt: new Date() });
    input.run.contextSnapshot = { ...input.run.contextSnapshot, issueId: issue.id,
      taskRetryRequestId: retryIntentId, previousRunId: sourceRunId };
    await db.update(heartbeatRuns).set({ contextSnapshot: input.run.contextSnapshot }).where(eq(heartbeatRuns.id, input.run.id));
    await db.insert(environmentLeases).values({ id: location.leaseId, companyId: issue.companyId,
      environmentId: location.environmentId, executionWorkspaceId: admitted.id, heartbeatRunId: input.run.id,
      issueId: issue.id, provider: "daytona", providerLeaseId: location.providerLeaseId,
      leasePolicy: "retain_on_failure", metadata: { agentId: input.agent.id, remoteCwd: location.remoteCwd } });
    await db.insert(agentWakeupRequests).values({ id: retryIntentId, companyId: issue.companyId,
      agentId: input.agent.id, reason: "task_retry", source: "on_demand", status: "coalesced",
      requestedByActorType: "user", requestedByActorId: "workspace-owner",
      runId: input.run.id, payload: { issueId: issue.id, taskRetry: { schema: "paperclip.task-retry.v1",
        generationId: retryIntentId, sourceRunId, actorId: "workspace-owner", strategy: "fresh_isolated_workspace" } } });
    const readiness = { mode: "fresh_isolated_workspace" as const, retryIntentId, sourceRunId, retainedSourceIds: [] };
    if (receiptKind === "recovery_action") await db.insert(issueRecoveryActions).values({ companyId: issue.companyId, sourceIssueId: issue.id,
      kind: "active_run_watchdog", status: "resolved", ownerType: "system", nextAction: "Committed fresh admission",
      cause: "native_continuation_requires_reconciliation", fingerprint: randomUUID(), evidence: { runId: sourceRunId,
        explicitUserContinuation: { runId: input.run.id, readiness }, systemRecovery: {
          ...createSystemRecovery(sourceRunId, retryIntentId), state: "exhausted", freshAttemptRunId: input.run.id } } });
    input.task.freshWorkspace = await readFreshWorkspaceReadiness(db, input.run);
    if (input.task.freshWorkspace?.mode === "fresh_isolated_workspace") {
      input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
      input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
      input.task.issueRef = { ...bound, executionWorkspaceId: null, executionWorkspacePreference: "create_new" };
    }
    acquire.mockClear();
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      persistedExecutionWorkspace: expect.objectContaining({ id: admitted.id }), reattachRemoteLease: { leaseId: location.leaseId, providerLeaseId: location.providerLeaseId, remoteCwd: location.remoteCwd } }));
    expect(input.task.freshWorkspace).toBeNull();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(admitted.id);
    const stored = await db.select().from(executionWorkspaces);
    expect(stored).toHaveLength(1);
    expect(await leases(input.run.id)).toMatchObject([{ id: location.leaseId, status: "active", executionWorkspaceId: admitted.id, providerLeaseId: location.providerLeaseId }]);
    expect(readRemoteWorkspaceAuthority(stored[0].metadata)).toEqual({ ...authority, location });
    const admittedInput = input.reuse.persistedNativeExecutionInput!;
    for (const field of ["companyId", "runId", "agentId", "issueId"] as const) {
      await expect(readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
        nativeExecutionInput: { ...admittedInput, binding: { ...admittedInput.binding, [field]: randomUUID() } },
      } })).rejects.toThrow("native_execution_workspace_admission_binding_mismatch");
    }
    await expect(readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
      nativeExecutionInput: { ...admittedInput, binding: { ...admittedInput.binding, executionWorkspaceId: randomUUID() } },
    } })).rejects.toThrow("native_execution_workspace_admission_missing");
    await expect(readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
      nativeExecutionInput: { ...admittedInput, binding: { ...admittedInput.binding, executionWorkspaceId: "opaque-workspace" } },
    } })).rejects.toThrow("native_execution_workspace_admission_missing");
    expect(await readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
      nativeExecutionInput: { ...admittedInput, binding: { ...admittedInput.binding, executionWorkspaceId: input.run.id } },
    } })).toEqual(readiness);
    await expect(readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
      nativeExecutionInput: { binding: admittedInput.binding },
    } })).rejects.toThrow();
    expect(await readFreshWorkspaceReadiness(db, { ...input.run, runnerProfileJson: {
      nativeExecutionInput: { ...admittedInput,
        binding: { ...admittedInput.binding, executionWorkspaceId: "opaque-controller" },
        provider: { kind: "cursor_cloud", model: "explicit-cloud-model",
          cursorCloud: { schema: "paperclip.cursor-cloud.config.v1", repos: [{ url: "https://github.com/example/fixture" }] } },
        session: { ...admittedInput.session, driverKind: "cursor_cloud_api" },
      },
    } })).toBeNull();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(admitted.id);
    expect(await db.select().from(executionWorkspaces)).toHaveLength(1);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function inheritedRemoteFixture(mode: "isolated_workspace" | "operator_branch") {
    const { input, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "71".repeat(32);
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.policy.requestedExecutionWorkspaceMode = mode;
    input.policy.effectiveExecutionWorkspaceMode = mode;
    const [parent] = await db.insert(issues).values({ companyId: issue.companyId, projectId: issue.projectId,
      projectWorkspaceId: issue.projectWorkspaceId, title: "Still running coordinator", assigneeAgentId: input.agent.id }).returning();
    const [writer] = await db.insert(heartbeatRuns).values({ companyId: issue.companyId, agentId: input.agent.id,
      nativeIssueId: parent.id, runtimeMode: "native", status: "running", startedAt: new Date(), lastOutputAt: new Date() }).returning();
    const authority = { schema: "paperclip.remote-workspace.v1" as const, epoch: 3,
      snapshotId: randomUUID(), source: { kind: "empty" as const }, location: null, writerRunId: writer.id, dirty: true };
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: parent.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Inherited remote workspace", mode, strategyType: "project_primary", providerType: "cloud_sandbox",
      cwd: `/workspaces/${randomUUID()}`, metadata: { remoteWorkspace: authority } }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace.id, executionWorkspacePreference: "reuse_existing" })
      .where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, executionWorkspaceId: workspace.id, executionWorkspacePreference: "reuse_existing" };
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(workspace);
    input.reuse.requestedShouldReuseExisting = true;
    input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({ issueExecutionWorkspaceId: workspace.id,
      issueExecutionWorkspacePreference: "reuse_existing", existingExecutionWorkspaceStatus: "active" });
    return { input, issue, envOrchestrator, parent, writer, workspace, authority };
  }

  it.each(["isolated_workspace", "operator_branch"] as const)("waits for the live writer of an inherited remote %s at reservation", async mode => {
    const { input, issue, envOrchestrator, parent, writer, workspace, authority } = await inheritedRemoteFixture(mode);
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(new Error("writer released; acquisition admitted"));
    const readAuthority = async () => readRemoteWorkspaceAuthority((await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, workspace.id)))[0].metadata);

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      constructor: WorkspaceBusyDeferral, code: "workspace_busy", executionWorkspaceId: workspace.id,
      holder: { runId: writer.id, issueId: parent.id }, wasIssueAssignee: true,
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(await readAuthority()).toEqual(authority);

    await db.update(heartbeatRuns).set({ lastOutputAt: new Date(Date.now() - WORKSPACE_BUSY_HOLDER_STALE_AFTER_MS - 1_000) })
      .where(eq(heartbeatRuns.id, writer.id));
    await db.insert(nativeRunFinalizations).values({ runId: writer.id, companyId: parent.companyId, issueId: parent.id,
      phase: "observed", attempt: 1, controllerGeneration: 1, leaseOwner: "silent-native-controller",
      leaseExpiresAt: new Date(Date.now() + 60_000) });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      constructor: WorkspaceBusyDeferral, code: "workspace_busy", holder: { runId: writer.id } });
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(nativeRunFinalizations.runId, writer.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ status: 409 });
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(heartbeatRuns.id, writer.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      constructor: WorkspaceBusyDeferral, code: "workspace_busy", holder: { runId: writer.id } });
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, writer.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ status: 409 });
    // An ended writer whose save has not settled still holds the workspace:
    // the next run waits from the writer's end, within the same holder cutoff.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, writer.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      constructor: WorkspaceBusyDeferral, code: "workspace_busy", executionWorkspaceId: workspace.id,
      holder: { runId: writer.id, issueId: parent.id, ended: true },
    });
    await db.update(heartbeatRuns).set({ finishedAt: new Date(Date.now() - WORKSPACE_BUSY_HOLDER_STALE_AFTER_MS - 1_000) })
      .where(eq(heartbeatRuns.id, writer.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ status: 409 });
    expect(await readAuthority()).toEqual(authority);
    expect(acquire).not.toHaveBeenCalled();

    const saved = { ...authority, writerRunId: null, dirty: false };
    await db.update(executionWorkspaces).set({ metadata: { remoteWorkspace: saved } }).where(eq(executionWorkspaces.id, workspace.id));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("writer released; acquisition admitted");
    expect(acquire).toHaveBeenCalledOnce();
    expect(await readAuthority()).toEqual({ ...saved, epoch: 4, writerRunId: input.run.id });
    const [bound] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(bound.executionWorkspaceId).toBe(workspace.id);
  });

  it("retains admitted ownership when a remote writer wait races with reassignment", async () => {
    const { input, issue } = await inheritedRemoteFixture("isolated_workspace");
    const [replacement] = await db.insert(agents).values({ companyId: issue.companyId,
      name: "New task owner", adapterType: "process" }).returning();
    input.controllerLease.assertOwned = async () => {
      await db.update(issues).set({ assigneeAgentId: replacement.id }).where(eq(issues.id, issue.id));
    };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_busy", wasIssueAssignee: true,
    });
    const [current] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(current.assigneeAgentId).toBe(replacement.id);
  });

  it("rejects automatic Core services before remote reservation or acquisition", async () => {
    const { input, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    input.policy.useIsolatedTaskDirectory = true;
    input.config.mergedConfig = { workspaceRuntime: { services: [{ name: "web", command: "node server.js" }] } };
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed", resultJson: { reason: "remote_workspace_runtime_services_unsupported" },
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
  });

  it.each(["claude_local", "codex_local", "cursor", "gemini_local", "grok_local", "kimi_local", "opencode_local", "pi_local"])("reserves remote storage for volume-free %s SSH tasks before acquiring the machine", async adapterType => {
    const { input, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    process.env.PAPERCLIP_EPHEMERAL_SERVER = "true";
    input.agent.adapterType = adapterType;
    await db.update(agents).set({ adapterType }).where(eq(agents.id, input.agent.id));
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, projectId: null, projectWorkspaceId: null };
    input.task.context = { issueId: issue.id };
    input.policy.useIsolatedTaskDirectory = true;
    const environment = await environmentService(db).create(input.agent.companyId, { name: `SSH ${adapterType}`, driver: "ssh", status: "active", envVars: {},
      config: { host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: "/home/fixture/work", useHostAuth: false } });
    input.environment.selectedEnvironmentId = environment.id;
    input.environment.selectedEnvironmentForConfig = environment;
    const resolveHost = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async () => { throw new Error("SSH acquisition admitted"); });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("SSH acquisition admitted");
    expect(acquire).toHaveBeenCalledOnce();
    expect(resolveHost).not.toHaveBeenCalled();
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, input.agent.companyId));
    expect(readRemoteWorkspaceAuthority(workspace.metadata)).toMatchObject({ source: { kind: "empty" }, writerRunId: input.run.id });
    const [bound] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(bound.executionWorkspaceId).toBe(workspace.id);
  });

  it.each([false, true])("configured local folders retain host authority only on durable servers (ephemeral=%s)", async ephemeral => {
    const { input, envOrchestrator } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    configureRemotePersistence();
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("local folder retained"));
    process.env.PAPERCLIP_EPHEMERAL_SERVER = String(ephemeral);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow(ephemeral
      ? "Volume-free servers require native Paperclip Runner execution with remote workspace storage." : "local folder retained");
    if (ephemeral) expect(resolve).not.toHaveBeenCalled();
    else expect(resolve).toHaveBeenCalledOnce();
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([false, true])("starts and continues a task whose project was saved with only a folder name (own worktree: %s)", async isolated => {
    const { input, issue } = await fixture(isolated);
    await db.update(projectWorkspaces).set({ cwd: "acorn-field-notes" }).where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    const first = await prepareHeartbeatWorkspace(db, input);
    const { cwd } = first.executionWorkspace;
    expect((await realpath(cwd)).startsWith(join(await realpath(home), "instances"))).toBe(true);
    expect(first.resolvedWorkspace.unusedSavedFolder).toEqual({ savedOn: "project", folder: "acorn-field-notes" });
    await writeFile(join(cwd, "index.html"), "site");
    await reuse(input, first.persistedExecutionWorkspace!);
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(next.executionWorkspace.cwd).toBe(cwd);
    expect(await readFile(join(cwd, "index.html"), "utf8")).toBe("site");
  }, 90_000);

  it("uses the project's repository when the project was saved with only a folder name", async () => {
    const { input, issue, source, run } = await fixture();
    input.task.context.executionIdentityRunId = run.id;
    await db.update(projectWorkspaces).set({ cwd: "acorn-field-notes", repoUrl: source }).where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    const { executionWorkspace, resolvedWorkspace } = await prepareHeartbeatWorkspace(db, input);
    expect(executionWorkspace.cwd).not.toBe(source);
    expect(await readFile(join(executionWorkspace.cwd, "README.md"), "utf8")).toBe("source content\n");
    expect(resolvedWorkspace.repoUrl).toBe(source);
  }, 90_000);

  it("names an incompatible project storage environment when a volume-free server rejects the run", async () => {
    const { input, envOrchestrator } = await fixture();
    const storage = await createPluginWorkspaceFixture(db, input.agent.companyId);
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      name: "Daytona", driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    configureRemotePersistence();
    process.env.PAPERCLIP_EPHEMERAL_SERVER = "true";
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    input.policy.projectExecutionWorkspacePolicy = { enabled: true, storageProviderPluginId: storage.pluginId };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ name: "ConfigurationIncompleteFailure",
      code: "configuration_incomplete",
      message: `This project's workspace storage (Storage) does not support the environment "Daytona". Use an agent in a compatible environment, or create a project for this environment.`,
      resultJson: { configurationIncomplete: { reason: "project_storage_environment_incompatible",
        storageProviderPluginId: storage.pluginId, environmentId: input.environment.selectedEnvironmentForConfig.id,
        fingerprint: `project_storage_environment:${storage.pluginId}:${input.environment.selectedEnvironmentForConfig.id}` } } });
    // An unavailable provider cannot explain the rejection; keep the original reason.
    input.policy.projectExecutionWorkspacePolicy = { enabled: true, storageProviderPluginId: randomUUID() };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow(
      "Volume-free servers require native Paperclip Runner execution with remote workspace storage.");
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, input.agent.companyId))).toHaveLength(0);
  });

  it.each(["configured-folder", "explicit-task-directory", "enrolled-remote"] as const)(
    "preserves effective configured cwd authority for %s", async scenario => {
      const { input, source, issue, envOrchestrator } = await fixture();
      configureRemotePersistence();
      await writeFile(join(source, "unpublished.txt"), "configured folder work\n");
      await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
      input.task.issueRef = { ...issue, projectId: null, projectWorkspaceId: null };
      input.task.context = { issueId: issue.id };
      input.config.mergedConfig = { cwd: source };
      await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, input.agent.id));
      input.agent.adapterType = "paperclip_runner";
      const [savedEnvironment] = await db.insert(environments).values({ name: `Configured cwd ${randomUUID()}`,
        driver: "sandbox", status: "active", config: { provider: "daytona" } }).returning();
      input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
        id: savedEnvironment.id, driver: "sandbox", config: { provider: "daytona" } };
      input.environment.selectedEnvironmentId = savedEnvironment.id;
      expect(input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled).toBe(true);
      if (scenario === "explicit-task-directory") {
        input.task.workspaceSelection = { version: 1, source: "explicit", selection: { kind: "task_directory" } };
        await db.update(issues).set({ workspaceSelection: input.task.workspaceSelection }).where(eq(issues.id, issue.id));
        input.policy.useIsolatedTaskDirectory = true;
      }
      let enrolledId: string | undefined;
      if (scenario === "enrolled-remote") {
        enrolledId = randomUUID();
        const [workspace] = await db.insert(executionWorkspaces).values({ id: enrolledId, companyId: issue.companyId,
          sourceIssueId: issue.id, name: "Existing remote workspace", cwd: `/workspaces/${enrolledId}`,
          providerType: "cloud_sandbox", strategyType: "project_primary", mode: "shared_workspace", status: "active",
          metadata: { remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, snapshotId: null,
            source: { kind: "empty" }, location: null, writerRunId: null, dirty: false } } }).returning();
        await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
        input.task.issueRef.executionWorkspaceId = workspace.id;
        input.reuse.existingExecutionWorkspace = toExecutionWorkspace(workspace);
        input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(workspace);
        input.reuse.requestedShouldReuseExisting = true;
        input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = false;
      }
      const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
      const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(new Error("configured cwd acquisition boundary"));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("configured cwd acquisition boundary");
      expect(acquire).toHaveBeenCalledOnce();
      const [workspace] = await db.select().from(executionWorkspaces);
      if (scenario === "configured-folder") {
        expect(resolve).toHaveBeenCalledOnce();
        expect(workspace).toMatchObject({ providerType: "local_fs", cwd: source });
        expect(workspace.metadata?.remoteWorkspace).toBeUndefined();
      } else {
        expect(resolve).not.toHaveBeenCalled();
        expect(workspace).toMatchObject({ providerType: "cloud_sandbox" });
        expect(workspace.metadata?.remoteWorkspace).toMatchObject({ source: { kind: "empty" }, writerRunId: input.run.id });
        if (enrolledId) expect(workspace.id).toBe(enrolledId);
      }
      expect(await readFile(join(source, "unpublished.txt"), "utf8")).toBe("configured folder work\n");
    },
  );

  it.each(["path", "file-url"] as const)("resumes an imported %s Git source from saved authority after its host files disappear", async sourceKind => {
    const { input, source, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "72".repeat(32);
    const upstream = join(home, `import-upstream-${randomUUID()}`);
    await execFile("git", ["clone", "--bare", source, upstream]);
    const repoUrl = sourceKind === "path" ? upstream : pathToFileURL(upstream).href;
    await execFile("git", ["-C", source, "remote", "add", "origin", repoUrl]);
    await writeFile(join(source, "unsaved.txt"), "imported untracked work\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, input.run.id));
    const [original] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Imported Git workspace", cwd: source, providerRef: source, repoUrl, baseRef: "main", branchName: "main",
      providerType: "local_fs", strategyType: "project_primary", mode: "shared_workspace", status: "active" }).returning();
    await db.update(issues).set({ executionWorkspaceId: original.id }).where(eq(issues.id, issue.id));
    const storage = createStorageService(createLocalDiskStorageProvider(join(home, `import-objects-${randomUUID()}`)));
    const migrationBefore = process.env.PAPERCLIP_EPHEMERAL_MIGRATION;
    process.env.PAPERCLIP_EPHEMERAL_MIGRATION = "true";
    try {
      await expect(migrateRemoteWorkspace({ db, storage, companyId: issue.companyId, workspaceId: original.id,
        apply: true, writersStopped: true })).resolves.toMatchObject({ applied: true });
    } finally {
      if (migrationBefore === undefined) delete process.env.PAPERCLIP_EPHEMERAL_MIGRATION;
      else process.env.PAPERCLIP_EPHEMERAL_MIGRATION = migrationBefore;
    }
    const [imported] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, original.id));
    const saved = readRemoteWorkspaceAuthority(imported.metadata)!;
    expect(saved).toMatchObject({ source: { kind: "git", repoUrl, ref: "main", branchName: "main" },
      snapshotId: expect.any(String), location: null, dirty: false, writerRunId: null });
    await rm(source, { recursive: true });
    await rm(upstream, { recursive: true });

    const [next] = await db.insert(heartbeatRuns).values({ companyId: issue.companyId, agentId: input.agent.id,
      issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    input.run = next;
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, input.agent.id));
    input.agent.adapterType = "paperclip_runner";
    const [environment] = await db.insert(environments).values({ name: `Imported source ${randomUUID()}`,
      driver: "sandbox", status: "active", config: { provider: "daytona" } }).returning();
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      id: environment.id, driver: "sandbox", config: { provider: "daytona" } };
    input.environment.selectedEnvironmentId = environment.id;
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = false;
    input.task.issueRef = { ...issue, executionWorkspaceId: imported.id };
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(sourceKind === "path" ? original : imported);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(sourceKind === "path" ? original : imported);
    input.reuse.requestedShouldReuseExisting = true;
    input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({ issueExecutionWorkspaceId: imported.id,
      issueExecutionWorkspacePreference: null, existingExecutionWorkspaceStatus: imported.status });
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const hostSeed = vi.spyOn(freshWorkspaceSeed, "materializeFreshWorkspaceSeed");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      expect(args.persistedExecutionWorkspace).toMatchObject({ id: imported.id, providerType: "cloud_sandbox" });
      const [reserved] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, imported.id));
      expect(readRemoteWorkspaceAuthority(reserved.metadata)).toMatchObject({
        snapshotId: saved.snapshotId, source: saved.source,
      });
      throw new Error("imported saved authority reached remote acquisition");
    });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("imported saved authority reached remote acquisition");
    expect(acquire).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
    expect(hostSeed).not.toHaveBeenCalled();
    const [after] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, imported.id));
    expect(readRemoteWorkspaceAuthority(after.metadata)).toMatchObject({ snapshotId: saved.snapshotId, source: saved.source });
    await expect(access(source)).rejects.toThrow();
    await expect(access(upstream)).rejects.toThrow();
  });

  it.each(["file:///tmp/repository", "/tmp/repository", "../repository", "C:\\work\\repository", "C:repository"])(
    "auto-enrollment leaves local repository source %s on the host authority", async repoUrl => {
      const { input, issue, envOrchestrator } = await fixture();
      input.agent.adapterType = "paperclip_runner";
      input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
        driver: "sandbox", config: { provider: "daytona" } };
      input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
      await db.update(projectWorkspaces).set({ cwd: null, sourceType: "git", repoUrl })
        .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
      const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
      configureRemotePersistence();
      const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("local repository retained"));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("local repository retained");
      expect(resolve).toHaveBeenCalledOnce();
      expect(acquire).not.toHaveBeenCalled();
      expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
    },
  );

  it.each(["https://", "ftp://example.com/repo", "javascript://invalid", "https://example.com/repo\ninvalid"])(
    "rejects malformed or unsupported repository source %s without a host fallback", async repoUrl => {
      const { input, issue, envOrchestrator } = await fixture();
      configureRemotePersistence();
      input.agent.adapterType = "paperclip_runner";
      input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
        driver: "sandbox", config: { provider: "daytona" } };
      await db.update(projectWorkspaces).set({ cwd: null, sourceType: "git", repoUrl })
        .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
      const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
      const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
        code: "workspace_validation_failed", resultJson: { reason: "remote_workspace_source_invalid" },
      });
      expect(resolve).not.toHaveBeenCalled(); expect(acquire).not.toHaveBeenCalled();
      expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
    },
  );

  it("does not turn an unauthorized configured-source selection into a host fallback", async () => {
    const { input, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.task.workspaceSelection = { version: 1, source: "explicit",
      selection: { kind: "configured_source", projectWorkspaceId: randomUUID(), mode: "shared" } };
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ status: 403 });
    expect(resolve).not.toHaveBeenCalled(); expect(acquire).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
  });

  it.each(["source", "effective-policy"] as const)("keeps plugin repository ownership via %s out of automatic Core enrollment", async ownership => {
    const { input, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    if (ownership === "effective-policy") input.policy.projectExecutionWorkspacePolicy = {
      enabled: true, storageProviderPluginId: randomUUID(), defaultMode: "isolated_workspace",
    };
    await db.update(projectWorkspaces).set({ cwd: null, sourceType: ownership === "source" ? "remote_managed" : "git", repoUrl: "https://github.com/example/managed.git" })
      .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("managed ownership retained"));
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("managed ownership retained");
    expect(resolve).toHaveBeenCalledOnce(); expect(acquire).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
  });

  it.each(["shared_workspace", "agent_default"] as const)("rejects concurrent shared writers resolved from %s before resolving a remote source", async requestedMode => {
    const { input, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.policy.useIsolatedTaskDirectory = true;
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    input.policy.requestedExecutionWorkspaceMode = requestedMode;
    input.policy.issueExecutionWorkspaceSettings = { sharedWorkspaceConcurrency: "allow" };
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("one active writer");
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([false, true])("holds execution while the selected workspace is migrating (remote: %s)", async remote => {
    const { input, source, issue, envOrchestrator } = await fixture();
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      sourceIssueId: issue.id, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
      name: "Migrating workspace", cwd: source, providerType: "local_fs", strategyType: "project_primary",
      mode: "shared_workspace", status: "active", metadata: { remoteWorkspaceMigration: { state: "running" } } }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issue.id));
    // The admission snapshot may predate the operator starting the import.
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace({ ...workspace, metadata: {} });
    if (remote) {
      input.agent.adapterType = "paperclip_runner";
      input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
        driver: "sandbox", config: { provider: "daytona" } };
      input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    }
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed", resultJson: { reason: "remote_workspace_migration_in_progress" },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
  });

  it("reserves private remote task files for an organizational project without a configured source", async () => {
    const { input, issue, source, envOrchestrator } = await fixture();
    await db.update(issues).set({ projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    await db.delete(projectWorkspaces).where(eq(projectWorkspaces.projectId, issue.projectId!));
    input.task.issueRef = await readIssue(issue.id);
    const project = (await projectService(db).getById(issue.projectId!))!;
    expect(project.workspaces).toEqual([]);
    expect(project.codebase).toMatchObject({ workspaceId: null, repoUrl: null, localFolder: null, origin: "managed_checkout" });
    await mkdir(project.codebase.managedFolder, { recursive: true });
    const sentinel = join(project.codebase.managedFolder, "unselected-project-files.txt");
    await writeFile(sentinel, "Unselected project files\n");
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.policy.requestedExecutionWorkspaceMode = "agent_default";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    const resolveHost = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      expect(args.persistedExecutionWorkspace).toMatchObject({ companyId: issue.companyId, sourceIssueId: issue.id,
        projectId: null, projectWorkspaceId: null, providerType: "cloud_sandbox", repoUrl: null,
        metadata: { remoteWorkspace: { source: { kind: "empty" }, writerRunId: input.run.id } } });
      throw new Error("private task workspace reached acquisition");
    });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("private task workspace reached acquisition");
    expect(acquire).toHaveBeenCalledOnce();
    expect(resolveHost).not.toHaveBeenCalled();
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.sourceIssueId, issue.id));
    expect(workspace).toMatchObject({ companyId: issue.companyId, sourceIssueId: issue.id,
      projectId: null, projectWorkspaceId: null, providerType: "cloud_sandbox", repoUrl: null });
    expect(workspace.cwd).toBe(`/workspaces/${workspace.id}`);
    expect((await readIssue(issue.id))).toMatchObject({ projectId: issue.projectId, executionWorkspaceId: workspace.id });
    await expect(access(workspace.cwd!)).rejects.toThrow();
    expect(await readFile(sentinel, "utf8")).toBe("Unselected project files\n");
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
  });

  it("reserves editable task copies for referenced projects before acquiring the remote environment", async () => {
    const { input, source, issue, envOrchestrator } = await fixture();
    const previous = new Map(["PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC_REMOTE"]
      .map(key => [key, process.env[key]]));
    vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "true");
    vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC_REMOTE", "true");
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    await db.update(projectWorkspaces).set({ cwd: null, sourceType: "git", repoUrl: "https://github.com/example/remote.git" })
      .where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    const [reference] = await db.insert(projects).values({ companyId: issue.companyId, name: "Referenced project" }).returning();
    const [repository] = await db.insert(projectWorkspaces).values({ companyId: issue.companyId, projectId: reference.id,
      name: "Referenced repository", sourceType: "git_repo", repoUrl: "https://github.com/example/reference.git" }).returning();
    await db.update(issues).set({ description: `[project](${buildProjectMentionHref(reference.id)})` }).where(eq(issues.id, issue.id));
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      expect(args.persistedExecutionWorkspace).toMatchObject({ companyId: issue.companyId, sourceIssueId: issue.id,
        metadata: { remoteWorkspace: { source: { kind: "git", repoUrl: "https://github.com/example/remote.git", repositories: [
          { id: repository.id, projectId: reference.id, projectWorkspaceId: repository.id,
            repoUrl: "https://github.com/example/reference.git" },
        ] } } } });
      const [stored] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, args.persistedExecutionWorkspace!.id));
      expect(readRemoteWorkspaceAuthority(stored.metadata)?.source.repositories?.[0]?.readOnly).not.toBe(true);
      throw new Error("editable project copies reached acquisition");
    });
    try {
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("editable project copies reached acquisition");
      expect(acquire).toHaveBeenCalledOnce();
      expect(await db.select().from(executionWorkspaces)).toHaveLength(1);
      expect(await readdir(source)).not.toContain(".paperclip-repositories");
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it("fences recovered native preparation when its controller claim changes or expires", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    const controller = await currentNativeControllerIdentity();
    const leaseOwner = `recovery:${randomUUID()}`;
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, input.run.id));
    input.run.runtimeMode = "native";
    configureRemotePersistence();
    input.policy.useIsolatedTaskDirectory = true;
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.environment.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;
    input.reuse.runOptions = { nativeLeaseOwner: leaseOwner };
    await db.insert(nativeRunFinalizations).values({ runId: input.run.id, companyId: issue.companyId,
      issueId: issue.id, phase: "preparing", attempt: 2, controllerGeneration: 3, leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 60_000), controllerBootId: controller.bootId,
      controllerPid: controller.pid, controllerProcessStartedAt: controller.processStartedAt });
    const authority = { db, companyId: issue.companyId, runId: input.run.id, leaseOwner,
      controllerGeneration: 3, providerAttempt: 2 };
    await expect(assertNativeSessionPreparationAuthority(authority)).resolves.toBeUndefined();
    await expect(assertNativeSessionPreparationAuthority({ ...authority, controllerGeneration: 2 }))
      .rejects.toThrow("native_session_lease_lost");
    await db.update(nativeRunFinalizations).set({ leaseOwner: "successor-controller" })
      .where(eq(nativeRunFinalizations.runId, input.run.id));
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("native_session_lease_lost");
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces)).toHaveLength(0);
    await db.update(nativeRunFinalizations).set({ leaseOwner, leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(nativeRunFinalizations.runId, input.run.id));
    await expect(assertNativeSessionPreparationAuthority(authority)).rejects.toThrow("native_session_lease_lost");
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(nativeRunFinalizations.runId, input.run.id));
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, input.run.id));
    await expect(assertNativeSessionPreparationAuthority(authority)).rejects.toThrow("native_session_lease_lost");
  });

  it.each([
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: false },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: true, portable: false },
    { fromDefault: true, mode: "isolated_workspace" as const, fresh: false, portable: false },
    { fromDefault: true, mode: "operator_branch" as const, fresh: false, portable: false },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true, replace: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true, replaceAfterPrepare: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true, verify: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true, verify: true, refuse: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: true, verify: true, restart: true },
    { fromDefault: false, mode: "isolated_workspace" as const, fresh: false, portable: false, environmentDrift: true },
  ])("prepares managed storage with the selected Launcher (fromDefault: $fromDefault, mode: $mode, fresh: $fresh, portable: $portable, replace: $replace, replaceAfterPrepare: $replaceAfterPrepare, verify: $verify, refuse: $refuse, restart: $restart, environmentDrift: $environmentDrift)", async ({ fromDefault, mode: defaultMode, fresh, portable, replace, replaceAfterPrepare, verify, refuse, restart, environmentDrift }) => {
    const { input, source, issue } = await fixture(true);
    if (portable) input.agent.adapterType = "paperclip_runner";
    const pluginKey = `test.managed-storage-${fromDefault}-${defaultMode}-${fresh}-${portable}${replace ? "-replacement" : replaceAfterPrepare ? "-late-replacement" : refuse ? "-refuse" : restart ? "-restart" : verify ? "-verify" : environmentDrift ? "-environment-drift" : ""}`;
    const [plugin] = await db.insert(plugins).values({ pluginKey, packageName: "test-storage", version: "1.0.0", apiVersion: 1, status: "ready", categories: ["workspace"],
      manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Storage", description: "Storage", author: "Test", categories: ["workspace"],
        workspaceProvider: { freshWorkspaceVersion: 1, finalizationVersion: 1, workspaceVerificationVersion: 1, modes: ["isolated_workspace", "operator_branch"], strategies: ["git_worktree"], ...(fromDefault ? { defaultForProjects: { mode: defaultMode, strategy: "git_worktree" as const } } : {}) }, capabilities: ["workspaces.manage", "events.subscribe", "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, configSchema: { type: "object" },
          ...(portable ? { sessionHandoffVersion: 1 as const, freshWorkspaceVersion: 1 as const } : {}) }],
        resourceLifecycle: ["project"], entrypoints: { worker: "./worker.js" } } }).returning();
    const [environment] = await db.insert(environments).values({ name: `Storage tasks ${pluginKey}`, driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} } }).returning();
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(environment.id);
    input.environment.selectedEnvironmentId = environment.id;
    const savedPolicy = fromDefault ? { enabled: true, storageProviderPluginId: plugin.id } : { enabled: true, storageProviderPluginId: plugin.id, defaultMode: "isolated_workspace" as const,
      workspaceStrategy: { type: "git_worktree" as const, baseRef: "main", branchTemplate: "test-{{issue.identifier}}" } };
    await db.update(projects).set({ executionWorkspacePolicy: savedPolicy }).where(eq(projects.id, issue.projectId!));
    {
      const policy = await effectiveProjectWorkspacePolicy(db, input.agent.companyId, savedPolicy, true);
      const mode = resolveExecutionWorkspaceMode({ projectPolicy: policy, issueSettings: null, legacyUseProjectWorkspace: null });
      input.policy.projectExecutionWorkspacePolicy = policy;
      input.policy.requestedExecutionWorkspaceMode = mode;
      input.policy.effectiveExecutionWorkspaceMode = mode;
      input.config.mergedConfig = buildExecutionWorkspaceAdapterConfig({ agentConfig: input.config.mergedConfig, projectPolicy: policy, issueSettings: null, mode, legacyUseProjectWorkspace: null });
    }
    await db.update(projectWorkspaces).set({ cwd: null, sourceType: "remote_managed", repoUrl: "https://github.com/example/repo.git" }).where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    await rm(source, { recursive: true });
    if (fresh) input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id, sourceRunId: input.run.id, retainedSourceIds: [] };
    const sequence: string[] = [];
    const providerLeaseId = randomUUID();
    const readyTaskId = replace ? randomUUID() : providerLeaseId;
    const replacementTaskId = randomUUID();
    let taskLease = { environmentId: environment.id, driverKey: "tasks", providerLeaseId: readyTaskId };
    const prepareRequests: Array<{ operation: Parameters<typeof callWorkspaceProvider>[2]["operation"]; operationId: string }> = [];
    const finalizationIds: string[] = [];
    let executionWorkspaceId: string | undefined;
    let loseVerificationReply = restart === true;
    input.services.workspaceWorkers = { isRunning: () => true, getWorker: () => ({ supportedMethods: [
      "workspaceOperation", "environmentTask", "environmentReleaseLease", ...(portable ? ["workspacePrepare"] : []),
    ] }), call: async (_: string, method: string, params: any) => {
      if (method === "environmentAcquireLease") {
        expect(replace || restart).toBe(true);
        expect(params.executionWorkspaceId).toBe(executionWorkspaceId);
        sequence.push(restart ? "allocate" : "replace");
        return { providerLeaseId: readyTaskId };
      }
      if (method === "environmentReleaseLease") {
        sequence.push("release");
        return { providerLeaseId: params.providerLeaseId, state: "stopped" };
      }
      if (method === "environmentTask") {
        if (replace && params.operation.kind !== "describe") {
          expect(params.taskId).toBe(providerLeaseId);
          if (params.operation.kind === "status")
            return { kind: "status", taskId: providerLeaseId, phase: "completed", executionStopped: true };
          expect(params.operation.kind).toBe("complete");
          return { kind: "accepted", taskId: providerLeaseId };
        }
        expect(params.taskId).toBe(readyTaskId);
        expect(params.operation.kind).toBe("describe");
        sequence.push("placement");
        return { kind: "description", taskId: readyTaskId, runner: { version: "test", digest: `sha256:${"a".repeat(64)}` } };
      }
      expect(params.taskLease).toEqual(portable && (!verify || executionWorkspaceId) ? taskLease : undefined);
      if (params.operation.kind === "finalize") {
        sequence.push("finalize");
        finalizationIds.push(params.operationId);
        return { kind: "finalized", headSha: "a".repeat(40), branchName: "test-WSP-1" };
      }
      if (params.operation.verifyExisting) {
        expect(method).toBe("workspaceOperation");
        sequence.push("workspace verify");
        if (loseVerificationReply) {
          loseVerificationReply = false;
          throw new Error("workspace verification reply lost");
        }
      } else if (portable && (!verify || executionWorkspaceId)) {
        expect(method).toBe("workspacePrepare");
        expect(params.phase).toBe("submit");
        expect(params.executionWorkspaceId).toBe(executionWorkspaceId);
        prepareRequests.push(params);
      }
      if (!params.operation.verifyExisting) sequence.push("workspace prepare");
      if (replaceAfterPrepare && prepareRequests.length === 2) throw new Error("lost workspace preparation reply");
      return { kind: "prepared", binding: { pluginId: plugin.id, projectId: issue.projectId, executionWorkspaceId: params.executionWorkspaceId,
        projectWorkspaceId: issue.projectWorkspaceId, sourceRevision: params.operation.source.revision,
        workspaceRef: replaceAfterPrepare && prepareRequests.length === 3 ? "provider:replacement-checkout" : "provider:checkout" },
        branchName: params.operation.branchName, baseSha: "a".repeat(40), created: refuse || !params.operation.verifyExisting, branchCreatedByRuntime: true };
    } } as any;
    input.services.envOrchestrator = environmentRunOrchestrator(db, {
      pluginWorkerManager: input.services.workspaceWorkers as never,
    });
    if (verify) {
      const prepared = await preparePluginWorkspace(db, input.services.workspaceWorkers, {
        companyId: input.agent.companyId, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
        issueId: issue.id, runId: input.run.id, agentId: input.agent.id, responsibleUserId: null,
        existingWorkspaceId: null, mode: "isolated_workspace", strategy: "git_worktree", branchName: "test-WSP-1",
      });
      const workspace = (await input.services.executionWorkspacesSvc.getStoredById(input.agent.companyId, prepared!.id))!;
      input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: workspace.id };
      input.reuse.existingExecutionWorkspace = input.reuse.reusableExistingExecutionWorkspace = workspace;
      input.task.freshWorkspace = input.task.retryWorkspaceCandidate = { mode: "reuse_issue_workspace",
        retryIntentId: randomUUID(), sourceRunId: randomUUID(), workspaceId: workspace.id, cwd: workspace.cwd };
      sequence.length = 0;
      prepareRequests.length = 0;
    }
    const acquire = input.services.envOrchestrator.acquireForRun;
    vi.spyOn(input.services.envOrchestrator, "acquireForRun").mockImplementation(async args => {
      sequence.push("acquire");
      if (!portable) {
        expect(args.persistedExecutionWorkspace).toMatchObject({ providerType: "plugin", cwd: null });
        return acquire({ ...args, selectedEnvironmentId: args.localEnvironmentId });
      }
      expect(args.persistedExecutionWorkspace).toMatchObject({ mode: defaultMode, id: expect.any(String) });
      executionWorkspaceId = args.persistedExecutionWorkspace!.id;
      if (restart) return acquire(args);
      const [lease] = await db.insert(environmentLeases).values({
        companyId: args.companyId, environmentId: environment.id, heartbeatRunId: args.heartbeatRunId, issueId: args.issueId,
        executionWorkspaceId: args.persistedExecutionWorkspace!.id, provider: `plugin:${pluginKey}:tasks`, providerLeaseId,
        status: "active", metadata: { driver: "plugin", pluginId: plugin.id, driverKey: "tasks", agentId: args.agentId,
          runnerTaskLease: true, ...(replace ? { runnerTaskReused: true } : {}) },
      }).returning();
      return { environment: input.environment.selectedEnvironmentForConfig!, lease: (await environmentService(db).getLeaseById(lease.id))!,
        leaseContext: buildEnvironmentLeaseContext(args), executionTransport: null };
    });
    vi.spyOn(input.services.envOrchestrator, "realizeForRun").mockImplementation(async args => {
      expect(args.executionWorkspace.providerBinding?.workspaceRef).toBe("provider:checkout");
      if (portable) expect(args.lease.providerLeaseId).toBe(readyTaskId);
      if (replaceAfterPrepare) {
        const runnerTask = async (operation: unknown, options?: { expectedTaskId?: string }) => {
          const kind = (operation as { kind: string }).kind;
          if (kind === "describe") {
            sequence.push("replace after prepare");
            await db.update(environmentLeases).set({ providerLeaseId: replacementTaskId }).where(eq(environmentLeases.id, args.lease.id));
            return { kind: "description", taskId: replacementTaskId };
          }
          if (kind === "prepare" && options?.expectedTaskId === replacementTaskId) {
            const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, executionWorkspaceId!));
            const lease = await environmentService(db).getLeaseById(args.lease.id);
            expect(workspace?.providerRef).toBe("provider:replacement-checkout");
            expect(lease?.metadata?.workspaceProvider).toEqual(workspace?.metadata?.workspaceProvider);
          }
          sequence.push(`runner ${kind}`);
        };
        return { lease: args.lease, workspaceRealization: {}, remoteExecution: null,
          persistedExecutionWorkspace: args.persistedExecutionWorkspace, executionTarget: {
            kind: "remote", transport: "sandbox", environmentId: environment.id, remoteCwd: ".", leaseId: args.lease.id, runnerTask,
          } };
      }
      throw new Error("reached execution handoff");
    });
    if (restart) {
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ kind: "transport", retryable: true });
      expect(sequence).toEqual(["acquire", "allocate", "workspace verify"]);
      const [lease] = await leases(input.run.id);
      expect(lease).toMatchObject({ providerLeaseId, status: "active" });
      expect((await readRun(input.run.id)).contextSnapshot?.retryWorkspaceRefusal).toBeUndefined();
      input.reuse.runOptions.nativeRestartRecovery = {
        kind: "bootstrap_incomplete", runId: input.run.id, leaseOwner: "restarted-controller",
        controllerGeneration: 2, providerAttempt: 1, restartKind: "hard", recoveryRequestId: null,
      };
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached execution handoff");
      expect(sequence).toEqual(["acquire", "allocate", "workspace verify", "acquire", "workspace verify", "placement", "workspace prepare"]);
      expect((await leases(input.run.id)).map(item => item.id)).toEqual([lease.id]);
      await db.update(environmentLeases).set({ metadata: { ...lease.metadata, runnerTaskDispatched: true } })
        .where(eq(environmentLeases.id, lease.id));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("Workspace verification lease already started execution");
      expect(sequence.slice(-2)).toEqual(["workspace prepare", "acquire"]);
      return;
    }
    if (refuse) {
      const candidate = input.task.retryWorkspaceCandidate!;
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow(RetryWorkspaceRefused);
      expect(sequence).toEqual(["acquire", "workspace verify", "release"]);
      const persisted = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.run.id)).then(([row]) => row);
      expect(persisted.contextSnapshot?.retryWorkspaceRefusal).toMatchObject({
        intentId: candidate.retryIntentId, workspaceId: candidate.workspaceId, leaseId: expect.any(String),
      });
      expect((await leases(input.run.id))[0]).toMatchObject({ status: "released", cleanupStatus: "success" });
      const next = new Error("fresh acquisition reached");
      vi.mocked(input.services.envOrchestrator.acquireForRun).mockRejectedValue(next);
      await expect(prepareHeartbeatWorkspace(db, {
        ...input, run: persisted,
        reuse: { ...input.reuse, existingExecutionWorkspace: null, reusableExistingExecutionWorkspace: null },
        task: { ...input.task, context: persisted.contextSnapshot!, retryWorkspaceCandidate: undefined,
          issueRef: { ...input.task.issueRef!, executionWorkspaceId: null },
          freshWorkspace: { mode: "fresh_isolated_workspace", retryIntentId: candidate.retryIntentId,
            sourceRunId: candidate.sourceRunId, retainedSourceIds: [] } },
      })).rejects.toBe(next);
      expect(input.services.envOrchestrator.acquireForRun).toHaveBeenLastCalledWith(expect.objectContaining({
        replacementWorkspaceCreation: expect.any(String), persistedExecutionWorkspace: expect.objectContaining({ id: expect.not.stringMatching(candidate.workspaceId) }),
      }));
      return;
    }
    const portableSequence = ["acquire", ...(verify ? ["workspace verify"] : []), ...(replace ? ["replace"] : []), "placement", "workspace prepare"];
    if (replaceAfterPrepare) {
      const { executionTarget } = await prepareHeartbeatWorkspace(db, input);
      if (executionTarget?.kind !== "remote" || executionTarget.transport !== "sandbox" || !executionTarget.runnerTask)
        throw new Error("Plugin Runner target missing");
      const call = executionTarget.runnerTask;
      await call({ kind: "prepare" }, { expectedTaskId: readyTaskId });
      expect(sequence).toEqual([...portableSequence, "runner prepare"]);
      await expect(call({ kind: "describe" })).resolves.toMatchObject({ taskId: replacementTaskId });
      taskLease = { ...taskLease, providerLeaseId: replacementTaskId };
      const expiredContext = new NativeExecutionContext({ binding: { companyId: input.agent.companyId,
        agentId: input.agent.id, runId: input.run.id } } as ConstructorParameters<typeof NativeExecutionContext>[0], 0);
      await expect(call({ kind: "prepare" }, { expectedTaskId: replacementTaskId, executionContext: expiredContext }))
        .rejects.toThrow("native_execution_startup_expired");
      expiredContext.finish();
      expect(sequence).toEqual([...portableSequence, "runner prepare", "replace after prepare"]);
      await expect(call({ kind: "prepare" }, { expectedTaskId: replacementTaskId })).rejects.toThrow();
      expect(sequence).toEqual([...portableSequence, "runner prepare", "replace after prepare", "workspace prepare"]);
      await call({ kind: "prepare" }, { expectedTaskId: replacementTaskId });
      await call({ kind: "resume" }, { expectedTaskId: replacementTaskId });
      await expect(call({ kind: "prepare" }, { expectedTaskId: randomUUID() })).rejects.toThrow("Workspace Launcher placement changed");
      expect(sequence).toEqual([...portableSequence, "runner prepare", "replace after prepare", "workspace prepare", "workspace prepare", "runner prepare", "runner resume"]);
      expect(prepareRequests[1]?.operationId).not.toBe(prepareRequests[0]?.operationId);
      expect(prepareRequests[2]?.operationId).toBe(prepareRequests[1]?.operationId);
      return;
    }
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached execution handoff");
    expect(sequence).toEqual(portable ? portableSequence : ["workspace prepare", "acquire"]);
    await expect(access(source)).rejects.toThrow();
    const [task] = await db.select().from(issues).where(eq(issues.id, issue.id));
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
    expect(workspace).toMatchObject({ providerType: "plugin", cwd: null, mode: defaultMode, strategyType: "git_worktree", branchName: fresh ? null : fromDefault ? "WSP-1-prepare-this-workspace" : "test-WSP-1" });
    if (environmentDrift) {
      const fingerprintOf = (row: typeof workspace) => (row.metadata?.configFingerprint as { workspaceHash: string }).workspaceHash;
      const freshnessFor = async (runId: string) => (await db.select().from(workspaceOperations)
        .where(eq(workspaceOperations.heartbeatRunId, runId))).filter(operation => operation.phase === "workspace_config_freshness");
      await db.update(environments).set({ config: { pluginKey, driverKey: "tasks", driverConfig: { template: "next" } } })
        .where(eq(environments.id, environment.id));
      input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(environment.id);
      await reuse(input, toExecutionWorkspace(workspace));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached execution handoff");
      const drifted = await freshnessFor(input.run.id);
      expect(drifted).toHaveLength(1);
      expect(drifted[0].metadata).toMatchObject({ action: "refresh", changedCategories: ["environment"], workspaceReused: true });
      const [refreshed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(fingerprintOf(refreshed)).not.toBe(fingerprintOf(workspace));
      await reuse(input, toExecutionWorkspace(refreshed));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("reached execution handoff");
      expect(await freshnessFor(input.run.id)).toEqual([]);
      const [settled] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(fingerprintOf(settled)).toBe(fingerprintOf(refreshed));
      return;
    }
    if (portable) {
      const finalization = { runId: input.run.id, agentId: input.agent.id };
      const plan = await resolvePluginWorkspaceFinalization(db, workspace, finalization);
      expect(plan).toEqual({ kind: "finalize", taskLease });
      await expect(finalizePluginWorkspace(db, input.services.workspaceWorkers, workspace, { ...finalization, plan }))
        .resolves.toMatchObject({ kind: "finalized" });
      expect(sequence).toEqual([...portableSequence, "finalize"]);
      await db.update(environmentLeases).set({ status: "released" }).where(and(
        eq(environmentLeases.companyId, input.agent.companyId), eq(environmentLeases.heartbeatRunId, input.run.id)));
      await expect(finalizePluginWorkspace(db, input.services.workspaceWorkers, workspace, {
        ...finalization, plan,
      })).resolves.toMatchObject({ kind: "finalized" });
      expect(finalizationIds).toEqual([finalizationIds[0], finalizationIds[0]]);
      const request = { workspace, pluginId: plugin.id, operation: prepareRequests[0]!.operation,
        runId: input.run.id, agentId: input.agent.id };
      await callWorkspaceProvider(db, input.services.workspaceWorkers, { ...request, taskLease });
      expect(prepareRequests[1]?.operationId).toBe(prepareRequests[0]?.operationId);
      taskLease = { ...taskLease, providerLeaseId: randomUUID() };
      await callWorkspaceProvider(db, input.services.workspaceWorkers, { ...request, taskLease });
      expect(prepareRequests).toHaveLength(3);
      expect(prepareRequests[2]?.operationId).not.toBe(prepareRequests[0]?.operationId);
    }
  });
  async function installDefault() {
    const [plugin] = await db.insert(plugins).values({ pluginKey: "test.default-storage", packageName: "test-storage", version: "1.0.0", status: "ready",
      manifestJson: { id: "test.default-storage", apiVersion: 1, version: "1.0.0", displayName: "Default storage", description: "Storage", author: "Test", categories: ["workspace"],
        workspaceProvider: { modes: ["isolated_workspace"], strategies: ["git_worktree"], defaultForProjects: { mode: "isolated_workspace", strategy: "git_worktree" } },
        capabilities: ["workspaces.manage", "events.subscribe"], resourceLifecycle: ["project"], entrypoints: { worker: "./worker.js" } } }).returning();
    return plugin;
  }
  it("keeps source-free project tasks outside installed provider preparation", async () => {
    const { input, issue } = await fixture();
    await installDefault();
    await db.update(issues).set({ projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    await db.delete(projectWorkspaces).where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    input.task.issueRef = { ...issue, projectWorkspaceId: null };
    input.policy.projectExecutionWorkspacePolicy = await effectiveProjectWorkspacePolicy(db, input.agent.companyId, null, false);
    const call = vi.fn();
    input.services.workspaceWorkers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call } as any;
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(prepared.executionWorkspace.cwd).toBeTruthy();
    expect(prepared.persistedExecutionWorkspace?.providerType).not.toBe("plugin");
    expect(call).not.toHaveBeenCalled();
  });
  it("pins a resolved Core choice through source selection when a default appears during setup", async () => {
    const { input, source } = await fixture();
    expect(input.policy.projectExecutionWorkspacePolicy).toBeNull();
    await installDefault();
    const call = vi.fn();
    input.services.workspaceWorkers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call } as any;
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(prepared.executionWorkspace.cwd).toBe(source);
    expect(prepared.persistedExecutionWorkspace?.providerType).not.toBe("plugin");
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    { project: false, savedSource: false },
    { project: true, savedSource: true },
    { project: true, savedSource: false },
  ])("keeps a fresh task reservation stable through repeated preparation (project: $project, saved source: $savedSource)", async ({ project, savedSource }) => {
    const { input, issue, envOrchestrator } = await fixture();
    if (!project) await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    else if (!savedSource) {
      await db.update(issues).set({ projectWorkspaceId: null }).where(eq(issues.id, issue.id));
      input.task.issueRef = { ...input.task.issueRef!, projectWorkspaceId: null };
    }
    const pluginKey = "test.fresh-task";
    await db.insert(plugins).values({ pluginKey, packageName: "test-tasks", version: "1.0.0", apiVersion: 1,
      status: "ready", categories: ["workspace"], manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Tasks", description: "Tasks", author: "Test", categories: ["workspace"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "./worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Task VM", configSchema: { type: "object" }, supportsTasks: true, freshWorkspaceVersion: 1 }] } });
    input.agent.adapterType = "paperclip_runner";
    if (!project) {
      input.task.issueRef = { ...input.task.issueRef!, projectId: null, projectWorkspaceId: null };
      input.task.context = { issueId: issue.id };
    }
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id, sourceRunId: input.run.id, retainedSourceIds: [] };
    input.policy.requestedExecutionWorkspaceMode = input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.config.mergedConfig = { workspaceStrategy: { type: "project_primary" } };
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin",
      config: { pluginKey, driverKey: "tasks" } };
    const stopped = new Error("Reached projectless environment handoff");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    const read = vi.spyOn(input.services.executionWorkspacesSvc, "getStoredById");
    for (let attempt = 0; attempt < 2; attempt++) await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect(read).toHaveBeenCalledWith(input.agent.companyId, input.run.id);
    expect(acquire).toHaveBeenCalledTimes(2);
    for (const [args] of acquire.mock.calls) expect(args.persistedExecutionWorkspace).toMatchObject({ id: input.run.id,
      providerType: "adapter_managed", projectId: project ? issue.projectId : null,
      projectWorkspaceId: project ? issue.projectWorkspaceId : null,
      metadata: { runnerTaskFreshWorkspace: { attemptId: input.run.id } } });
    const rows = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, input.agent.companyId));
    expect(rows).toHaveLength(1);
    const [task] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(task.projectWorkspaceId).toBe(project ? issue.projectWorkspaceId : null);
  });
  it.each(["implicit", "task", "agent"] as const)("keeps provider directory selection after a fresh task succeeds (strategy: %s)", async strategySource => {
    const { input, issue, envOrchestrator } = await fixture();
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, projectId: null, projectWorkspaceId: null };
    input.task.context = { issueId: issue.id };
    const pluginKey = "test.fresh-followup";
    await db.insert(plugins).values({ pluginKey, packageName: "test-tasks", version: "1.0.0", apiVersion: 1,
      status: "ready", categories: ["workspace"], manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Tasks", description: "Tasks", author: "Test", categories: ["workspace"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "./worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Task VM", configSchema: { type: "object" }, supportsTasks: true, freshWorkspaceVersion: 1 }] } });
    const environment = await environmentService(db).create({ name: `Task computer ${issue.id}`, driver: "plugin", status: "active", envVars: {}, config: { pluginKey, driverKey: "tasks" } });
    input.agent = { ...input.agent, adapterType: "paperclip_runner", defaultEnvironmentId: environment.id };
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(environment.id);
    input.policy.requestedExecutionWorkspaceMode = input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id, sourceRunId: input.run.id, retainedSourceIds: [] };
    const stopped = new Error("Provider directory prepared");
    vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const [task] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(task.executionWorkspaceSettings).toEqual({ mode: "isolated_workspace" });
    const settings = { mode: "isolated_workspace" as const, ...(strategySource === "task" ? { workspaceStrategy: { type: "git_worktree" as const } } : {}) };
    const agentConfig = strategySource === "agent" ? { workspaceStrategy: { type: "git_worktree" as const } } : {};
    const selection = await selectHeartbeatEnvironment(db, {
      run: input.run, agent: input.agent,
      task: { issueRef: task, issueContext: task, issueId: issue.id, context: input.task.context,
        executionProjectId: null, workspaceProjectContext: null, boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null },
      policy: { ...input.policy, issueExecutionWorkspaceSettings: settings },
      config: { config: agentConfig, sourceWorkspaceConfig: buildExecutionWorkspaceAdapterConfig({ agentConfig, projectPolicy: null,
        issueSettings: settings, mode: "isolated_workspace", legacyUseProjectWorkspace: null }), issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: async () => null, findExecutionWorkspaceHolder: async () => null },
    });
    expect(selection.useIsolatedTaskDirectory).toBe(strategySource === "implicit");
    expect(selection.reusableExistingExecutionWorkspace?.id).toBe(task.executionWorkspaceId);
  });

  it("detaches and replaces a projectless fresh task directory when the same agent switches plugin environments", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, projectId: null, projectWorkspaceId: null };
    input.task.context = { issueId: issue.id };
    const pluginKey = "test.fresh-env-switch";
    await db.insert(plugins).values({ pluginKey, packageName: "test-tasks", version: "1.0.0", apiVersion: 1,
      status: "ready", categories: ["workspace"], manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Tasks", description: "Tasks", author: "Test", categories: ["workspace"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "./worker.js" },
        environmentDrivers: [
          { driverKey: "first", displayName: "First VM", configSchema: { type: "object" }, supportsTasks: true, freshWorkspaceVersion: 1 },
          { driverKey: "second", displayName: "Second VM", configSchema: { type: "object" }, supportsTasks: true, freshWorkspaceVersion: 1 },
        ] } });
    const firstEnv = await environmentService(db).create({ name: `First ${issue.id}`, driver: "plugin", status: "active", envVars: {}, config: { pluginKey, driverKey: "first" } });
    const secondEnv = await environmentService(db).create({ name: `Second ${issue.id}`, driver: "plugin", status: "active", envVars: {}, config: { pluginKey, driverKey: "second" } });
    input.agent = { ...input.agent, adapterType: "paperclip_runner", defaultEnvironmentId: firstEnv.id };
    input.environment.selectedEnvironmentId = firstEnv.id;
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(firstEnv.id);
    input.policy.requestedExecutionWorkspaceMode = input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id, sourceRunId: input.run.id, retainedSourceIds: [] };
    const stopped = new Error("Reached plugin acquisition");
    vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);

    const readWorkspace = async () => (await input.services.executionWorkspacesSvc.getStoredById(
      issue.companyId, (await readIssue(issue.id)).executionWorkspaceId!))!;
    const firstWorkspace = await readWorkspace();
    expect(firstWorkspace.cwd).toBe(`/workspaces/${firstWorkspace.id}`);
    expect(firstWorkspace.metadata?.runnerTaskFreshWorkspace).toMatchObject({ attemptId: firstWorkspace.id });

    await reuse(input, firstWorkspace);
    input.task.freshWorkspace = null;
    input.agent = { ...input.agent, defaultEnvironmentId: secondEnv.id };
    input.environment.selectedEnvironmentId = secondEnv.id;
    input.environment.selectedEnvironmentForConfig = await environmentService(db).getById(secondEnv.id);

    const otherPluginEnv = await environmentService(db).create({ name: `Other ${issue.id}`, driver: "plugin", status: "active", envVars: {}, config: { pluginKey: `other.${issue.id}`, driverKey: "second" } });
    const [otherAgent] = await db.insert(agents).values({
      companyId: issue.companyId, name: "Other Agent", adapterType: "paperclip_runner", status: "active",
      defaultEnvironmentId: otherPluginEnv.id,
    }).returning();
    // Another agent in another environment cannot take over the saved
    // workspace; the owner must assign the task to that environment.
    await expect(prepareHeartbeatWorkspace(db, {
      ...input,
      agent: otherAgent,
      environment: {
        ...input.environment,
        selectedEnvironmentId: otherPluginEnv.id,
        selectedEnvironmentForConfig: await environmentService(db).getById(otherPluginEnv.id),
      },
    })).rejects.toMatchObject({
      code: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "retained_workspace_environment_incompatible",
        executionWorkspaceId: firstWorkspace.id, environmentId: otherPluginEnv.id,
        retainedEnvironmentId: firstEnv.id, retainedByAnotherAgent: true } },
    });

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const secondWorkspace = await readWorkspace();
    expect(secondWorkspace.id).not.toBe(firstWorkspace.id);
    expect(secondWorkspace.metadata?.runnerTaskWorkspaceOwner).toEqual({
      agentId: input.agent.id, environmentId: secondEnv.id, pluginKey, driverKey: "second",
    });
    expect(await input.services.executionWorkspacesSvc.getStoredById(issue.companyId, firstWorkspace.id)).toMatchObject({
      status: "idle",
      metadata: {
        runnerTaskFreshWorkspace: firstWorkspace.metadata?.runnerTaskFreshWorkspace,
        runnerTaskWorkspaceOwner: firstWorkspace.metadata?.runnerTaskWorkspaceOwner,
      },
    });
  });

});
