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
import { buildHeartbeatWorkspaceConfiguration } from "./execution-configuration.js";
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

describe.skipIf(!support.supported && !externalDatabaseUrl)("heartbeat workspace preparation boundary (part 2)", () => {
  useWorkspacePreparationHarness();

  it("keeps plugin-owned storage untouched when a fresh attempt provider is unavailable", async () => {
    const { input, source, issue } = await fixture(true);
    await db.update(projects).set({ executionWorkspacePolicy: {
      enabled: true, storageProviderPluginId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    } }).where(eq(projects.id, issue.projectId!));
    input.policy.projectExecutionWorkspacePolicy = { enabled: true, storageProviderPluginId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    const call = vi.fn();
    input.services.workspaceWorkers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call } as any;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("workspace storage plugin is unavailable");
    expect(call).not.toHaveBeenCalled();
    expect(await leases(input.run.id)).toHaveLength(0);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBeNull();
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
  });

  it("a fresh retry creates independent files and Git storage instead of reopening a configured task branch", async () => {
    const { input, source, issue } = await fixture(true);
    const original = await prepareHeartbeatWorkspace(db, input);
    const sourceRunId = input.run.id;
    await writeFile(join(original.executionWorkspace.cwd, "unpublished.txt"), "keep the old work\n");
    // The failed source has stopped and released its lease.
    await db.update(environmentLeases).set({ status: "expired", cleanupStatus: "success", releasedAt: new Date() })
      .where(eq(environmentLeases.heartbeatRunId, sourceRunId));
    const [nextRun] = await db.insert(heartbeatRuns).values({ companyId: input.run.companyId,
      agentId: input.agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: nextRun.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    input.run = nextRun;
    input.task.issueRef = { ...issue, executionWorkspaceId: null, executionWorkspacePreference: "create_new" };
    const replacement = await prepareHeartbeatWorkspace(db, input);
    expect(replacement.persistedExecutionWorkspace!.id).not.toBe(original.persistedExecutionWorkspace!.id);
    expect(replacement.executionWorkspace.cwd).not.toBe(original.executionWorkspace.cwd);
    expect(replacement.executionWorkspace.cwd).not.toBe(source);
    expect(await readFile(join(replacement.executionWorkspace.cwd, "README.md"), "utf8")).toBe("source content\n");
    expect(await readFile(join(original.executionWorkspace.cwd, "unpublished.txt"), "utf8")).toBe("keep the old work\n");
    const common = await execFile("git", ["-C", replacement.executionWorkspace.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    expect(common.stdout.trim()).toBe(join(replacement.executionWorkspace.cwd, ".git"));
    await expect(access(join(replacement.executionWorkspace.cwd, "unpublished.txt"))).rejects.toThrow();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(replacement.persistedExecutionWorkspace!.id);
    // R2: the fresh attempt is told where the retained prior files are.
    expect(input.task.context.priorWorkspace).toEqual({ sourceRunId,
      path: original.executionWorkspace.cwd, branchName: original.executionWorkspace.branchName,
      changedFilesKnown: true, changedFileCount: 1, changedFiles: ["unpublished.txt"] });
  }, 30_000);

  it.each(["historical_first", "recovery_first"] as const)(
    "prepares the admitted fresh directory with sibling holds in either order: %s", async order => {
      const { input, source, issue } = await fixture(true);
      const original = await prepareHeartbeatWorkspace(db, input);
      await writeFile(join(original.executionWorkspace.cwd, "unpublished.txt"), "keep the old work\n");
      const sourceRunId = input.run.id, retryIntentId = randomUUID();
      const [nextRun] = await db.insert(heartbeatRuns).values({ companyId: input.run.companyId,
        agentId: input.agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy",
        contextSnapshot: { issueId: issue.id, taskRetryRequestId: retryIntentId } }).returning();
      await db.insert(agentWakeupRequests).values({ id: retryIntentId, companyId: input.run.companyId,
        agentId: input.agent.id, reason: "task_retry", source: "on_demand", status: "coalesced", runId: nextRun.id,
        payload: { issueId: issue.id } });
      const readiness = { mode: "fresh_isolated_workspace" as const, retryIntentId, sourceRunId, retainedSourceIds: [] };
      const evidence = { runId: sourceRunId, explicitUserContinuation: { runId: nextRun.id, readiness } };
      const hold = { companyId: input.run.companyId, sourceIssueId: issue.id, kind: "active_run_watchdog",
        status: "resolved", ownerType: "system", nextAction: "Preserve the original source outcome." };
      const historical = { ...hold, cause: "native_session_retry_exhausted", fingerprint: randomUUID(), evidence };
      const recovery = { ...hold, cause: "native_continuation_requires_reconciliation", fingerprint: randomUUID(),
        evidence: { ...evidence, systemRecovery: { ...createSystemRecovery(sourceRunId, retryIntentId),
          state: "exhausted", freshAttemptRunId: nextRun.id } } };
      await db.insert(issueRecoveryActions).values(order === "historical_first" ? [historical, recovery] : [recovery, historical]);
      // Use the same committed-receipt lookup as run preparation, not a
      // hand-built freshWorkspace input. The historical hold has no generation.
      input.task.freshWorkspace = await readFreshWorkspaceReadiness(db, nextRun);
      expect(input.task.freshWorkspace).toEqual(readiness);
      input.run = nextRun;
      input.task.issueRef = { ...issue, executionWorkspaceId: null, executionWorkspacePreference: "create_new" };
      const replacement = await prepareHeartbeatWorkspace(db, input);
      expect(replacement.executionWorkspace.cwd).not.toBe(original.executionWorkspace.cwd);
      expect(replacement.executionWorkspace.cwd).not.toBe(source);
      expect(await readFile(join(replacement.executionWorkspace.cwd, "README.md"), "utf8")).toBe("source content\n");
      await expect(access(join(replacement.executionWorkspace.cwd, "unpublished.txt"))).rejects.toThrow();
      expect(await readFile(join(original.executionWorkspace.cwd, "unpublished.txt"), "utf8")).toBe("keep the old work\n");
      const common = await execFile("git", ["-C", replacement.executionWorkspace.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      expect(common.stdout.trim()).toBe(join(replacement.executionWorkspace.cwd, ".git"));
      expect((await readIssue(issue.id)).executionWorkspaceId).toBe(replacement.persistedExecutionWorkspace!.id);
    }, 30_000,
  );

  it("starts a fresh clean task directory without treating it as a Git source", async () => {
    const { input, source, issue } = await fixture();
    input.policy.useIsolatedTaskDirectory = true;
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(prepared.executionWorkspace.cwd).toContain("/isolated-workspace-attempts/");
    expect(prepared.executionWorkspace.cwd).toContain(`/${input.run.id}`);
    expect(prepared.executionWorkspace.cwd).not.toBe(source);
    await expect(access(join(prepared.executionWorkspace.cwd, "README.md"))).rejects.toThrow();
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(prepared.persistedExecutionWorkspace!.id);
  });

  it("prepares a repository-free local task directory without a Git worktree", async () => {
    const { input, issue } = await fixture();
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    input.task.context = { issueId: issue.id };
    input.policy.useIsolatedTaskDirectory = true;
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree" } };
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(await realpath(prepared.executionWorkspace.cwd)).toBe(
      join(await realpath(resolvePaperclipInstanceRoot()), "isolated-workspaces", input.agent.companyId, issue.id),
    );
    expect(prepared.persistedExecutionWorkspace).toMatchObject({
      mode: "isolated_workspace",
      strategyType: "project_primary",
      sourceIssueId: issue.id,
    });
  });

  it("reuses a bound ordinary repository-free plugin task directory across turns without requiring a Git worktree", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, input.agent.id));
    const pluginEnvironment = await environmentService(db).create(input.agent.companyId, {
      name: `Plugin task dir ${issue.id}`,
      driver: "plugin",
      status: "active",
      envVars: {},
      config: { pluginKey: "test.tasks", driverKey: "tasks" },
    });
    await db.update(agents).set({ defaultEnvironmentId: pluginEnvironment.id }).where(eq(agents.id, input.agent.id));
    input.agent = { ...input.agent, adapterType: "paperclip_runner", defaultEnvironmentId: pluginEnvironment.id };
    input.task.context = { issueId: issue.id };
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";

    const selectForTurn = async (issueExecutionWorkspaceSettings: typeof input.policy.issueExecutionWorkspaceSettings) => {
      const currentIssue = await readIssue(issue.id);
      return selectHeartbeatEnvironment(db, {
        run: input.run,
        agent: input.agent,
        task: {
          issueRef: currentIssue,
          issueContext: currentIssue,
          issueId: issue.id,
          context: input.task.context,
          executionProjectId: null,
          workspaceProjectContext: { hasWorkspace: false },
          boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: false,
          taskWorkspaceIntent: null,
          responsibleUserId: null,
        },
        policy: {
          ...input.policy,
          issueExecutionWorkspaceSettings,
        },
        config: {
          config: input.agent.adapterConfig,
          sourceWorkspaceConfig: input.agent.adapterConfig,
          issueAssigneeOverrides: null,
        },
        services: {
          environmentsSvc: environmentService(db),
          executionWorkspacesSvc: executionWorkspaceService(db),
          instanceSettings: instanceSettingsService(db),
          findSharedWorkspaceHolder: async () => null,
          findExecutionWorkspaceHolder: async () => null,
        },
      });
    };

    const stopped = new Error("Plugin task directory acquisition boundary");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);

    const turn1 = await selectForTurn({ mode: "isolated_workspace" });
    expect(turn1.useIsolatedTaskDirectory).toBe(true);
    input.task.issueRef = await readIssue(issue.id);
    input.policy.useIsolatedTaskDirectory = turn1.useIsolatedTaskDirectory;
    input.environment = {
      ...input.environment,
      selectedEnvironmentId: turn1.selectedEnvironmentId,
      selectedEnvironmentForConfig: turn1.selectedEnvironmentForConfig,
      environmentResolution: turn1.environmentResolution,
      resolvedInstanceSettings: turn1.resolvedInstanceSettings,
    };
    input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree" } };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);

    const boundId = (await readIssue(issue.id)).executionWorkspaceId!;
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, boundId));
    expect(workspace).toMatchObject({
      cwd: `/workspaces/${issue.id}`,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      providerType: "adapter_managed",
      projectWorkspaceId: null,
      sourceIssueId: issue.id,
    });

    const turn2 = await selectForTurn({ mode: "isolated_workspace" });
    expect(turn2.useIsolatedTaskDirectory).toBe(true);
    input.task.issueRef = await readIssue(issue.id);
    input.policy.useIsolatedTaskDirectory = turn2.useIsolatedTaskDirectory;
    input.reuse.existingExecutionWorkspace = turn2.existingExecutionWorkspace;
    input.reuse.reusableExistingExecutionWorkspace = turn2.reusableExistingExecutionWorkspace;
    input.reuse.requestedShouldReuseExisting = turn2.requestedShouldReuseExisting;
    input.reuse.workspaceReuseRequest = turn2.workspaceReuseRequest;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(boundId);
    expect(acquire).toHaveBeenCalledTimes(2);

    const turn2ExplicitGit = await selectForTurn({
      mode: "isolated_workspace",
      workspaceStrategy: { type: "git_worktree" },
    });
    expect(turn2ExplicitGit.useIsolatedTaskDirectory).toBe(false);
    input.policy.useIsolatedTaskDirectory = turn2ExplicitGit.useIsolatedTaskDirectory;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { reason: "plugin_workspace_strategy_unsupported" },
    });
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it.each(["reuse", "explicit_git", "foreign_path", "missing_path", "symlink_path", "binding_changed", "canonical_retry", "canonical_warning", "canonical_unknown_warning", "canonical_provider_warning", "canonical_fresh", "canonical_lease", "canonical_result", "canonical_controller", "canonical_output", "canonical_measurement", "canonical_repaired_git"] as const)("recomputes ordinary-turn policy for a saved source-free fresh directory: %s", async scenario => {
    const { input, issue } = await fixture();
    const userId = `directory-owner-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Directory owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: input.agent.companyId, principalId: userId, principalType: "user", membershipRole: "owner", status: "active" });
    await db.update(companies).set({ defaultResponsibleUserId: userId }).where(eq(companies.id, input.agent.companyId));
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null, status: "in_progress", responsibleUserId: userId }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    input.task.context = { issueId: issue.id };
    input.policy.useIsolatedTaskDirectory = true;
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree" } };
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    const original = await prepareHeartbeatWorkspace(db, input);
    const workspace = original.persistedExecutionWorkspace!;
    await writeFile(join(workspace.cwd!, "saved-review.txt"), "completed snapshot review\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, input.run.id));
    await db.update(environmentLeases).set({ status: "expired", cleanupStatus: "success", releasedAt: new Date() }).where(eq(environmentLeases.heartbeatRunId, input.run.id));
    const adapterType = "process";
    const originalAdapter = getServerAdapter(adapterType);
    let preservedCwd = workspace.cwd!;
    if (scenario === "explicit_git" || scenario.startsWith("canonical_")) await db.update(issues).set({ executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } } }).where(eq(issues.id, issue.id));
    if (scenario === "foreign_path") {
      const outside = join(home, "unowned-directory"); await mkdir(outside);
      await db.update(executionWorkspaces).set({ cwd: outside }).where(eq(executionWorkspaces.id, workspace.id));
    }
    if (scenario === "missing_path" || scenario === "symlink_path") {
      preservedCwd = join(home, `retained-files-${issue.id}`); await rename(workspace.cwd!, preservedCwd);
      if (scenario === "symlink_path") await symlink(preservedCwd, workspace.cwd!);
    }
    if (scenario === "binding_changed") await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issue.id));
    const freshExpected = ["canonical_unknown_warning", "canonical_provider_warning", "canonical_fresh", "canonical_lease", "canonical_result", "canonical_controller", "canonical_output", "canonical_measurement"].includes(scenario);
    const executed = vi.fn(async (execution: AdapterExecutionContext) => {
      const [lease] = await leases(execution.runId);
      if (freshExpected) {
        expect(lease.executionWorkspaceId).not.toBe(workspace.id);
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
        return { exitCode: 0, signal: null, timedOut: false, summary: "Fresh workspace required" };
      }
      if (scenario !== "canonical_repaired_git") expect(lease.executionWorkspaceId).toBe(workspace.id);
      const activeWorkspace = await input.services.executionWorkspacesSvc.getStoredById(input.agent.companyId, lease.executionWorkspaceId!);
      if (scenario === "canonical_repaired_git") {
        expect(execution.config.workspaceStrategy).toMatchObject({ type: "git_worktree" });
        expect((await execFile("git", ["-C", activeWorkspace!.cwd!, "rev-parse", "--is-inside-work-tree"])).stdout.trim()).toBe("true");
      }
      else expect(activeWorkspace?.cwd).toBe(workspace.cwd);
      expect(await readFile(join(activeWorkspace!.cwd!, "saved-review.txt"), "utf8")).toBe("completed snapshot review\n");
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
      return { exitCode: 0, signal: null, timedOut: false, summary: "Retained review confirmed" };
    });
    registerServerAdapter({ ...originalAdapter, type: adapterType, supportsLocalAgentJwt: false, execute: executed,
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }) });
    await db.update(agents).set({ adapterType, status: "idle", adapterConfig: { workspaceStrategy: { type: "git_worktree" } } }).where(eq(agents.id, input.agent.id));
    if (scenario.includes("warning")) await db.insert(companyObservability).values({ companyId: input.agent.companyId, revision: randomUUID(), enabled: true,
      destination: { provider: "otlp", endpointBaseUrl: "https://collector.example/otel" },
      capture: { userPrompts: false, assistantResponses: false, toolDetails: false, toolContent: false } });
    const heartbeat = heartbeatService(db);
    try {
      const next = await heartbeat.wakeup(input.agent.id, { source: "on_demand", triggerDetail: "manual", reason: "manual",
        requestedByActorType: "user", requestedByActorId: userId, payload: { issueId: issue.id }, contextSnapshot: { issueId: issue.id } });
      await heartbeat.drainActiveRunExecutions();
      let finalRunId = next?.id;
      if (scenario.startsWith("canonical_")) {
        expect(await readRun(next!.id)).toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
        expect(executed).not.toHaveBeenCalled();
        if (scenario.includes("warning")) {
          const warning = (await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, next!.id))).find(event => event.seq === 1)!;
          expect(warning).toMatchObject({ eventType: "agent_observability.unavailable", payload: { reason: "unsupported_harness" } });
          if (scenario === "canonical_unknown_warning") await db.update(heartbeatRunEvents).set({ payload: { ...warning.payload, reason: "unknown" } }).where(eq(heartbeatRunEvents.id, warning.id));
          if (scenario === "canonical_provider_warning") await db.update(heartbeatRunEvents).set({ sourcePayloadSha256: "a".repeat(64), protocolSchemaVersion: 1 }).where(eq(heartbeatRunEvents.id, warning.id));
        }
        if (scenario === "canonical_lease") await db.insert(environmentLeases).values({ companyId: input.agent.companyId, issueId: issue.id, heartbeatRunId: next!.id, provider: "local_fs", status: "expired", cleanupStatus: "success" });
        if (scenario === "canonical_result") { const failed = await readRun(next!.id); await db.update(heartbeatRuns).set({ resultJson: { ...failed.resultJson, acceptedResult: { outcome: "unknown" } } }).where(eq(heartbeatRuns.id, next!.id)); }
        if (scenario === "canonical_controller") await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(heartbeatRuns.id, next!.id));
        if (scenario === "canonical_output") await db.update(heartbeatRuns).set({ lastOutputSeq: 1 }).where(eq(heartbeatRuns.id, next!.id));
        if (scenario === "canonical_measurement") { const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, next!.id)); const measured = events.find(event => event.eventType === "lifecycle")!; await db.update(heartbeatRunEvents).set({ payload: { ...measured.payload, durationMs: -1 } }).where(eq(heartbeatRunEvents.id, measured.id)); }
        if (scenario === "canonical_repaired_git") {
          await execFile("git", ["init", "--initial-branch=main", workspace.cwd!]);
          await execFile("git", ["-C", workspace.cwd!, "config", "user.email", "test@example.com"]);
          await execFile("git", ["-C", workspace.cwd!, "config", "user.name", "Directory repair"]);
          await execFile("git", ["-C", workspace.cwd!, "add", "."]);
          await execFile("git", ["-C", workspace.cwd!, "commit", "-m", "Retain saved review"]);
        } else await db.update(issues).set({ executionWorkspaceSettings: { mode: "isolated_workspace" } }).where(eq(issues.id, issue.id));
        const intent = await requestTaskRetry({ db, companyId: input.agent.companyId, issueId: issue.id,
          actorId: userId, actorSource: "local_implicit", observedRunId: next!.id, idempotencyKey: randomUUID() });
        expect(intent.requestId).toBeTruthy();
        if (scenario === "canonical_fresh") await db.update(agentWakeupRequests).set({ payload: sql`jsonb_set(${agentWakeupRequests.payload}, '{taskRetry,strategy}', '"fresh_isolated_workspace"'::jsonb)` }).where(eq(agentWakeupRequests.id, intent.requestId!));
        await heartbeat.resumeTaskRetry(input.agent.companyId, intent.requestId!);
        await heartbeat.drainActiveRunExecutions();
        const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, intent.requestId!));
        expect(receipt.runId).toBeTruthy();
        finalRunId = receipt.runId!;
      }
      const continued = scenario === "reuse" || scenario.startsWith("canonical_");
      if (scenario === "binding_changed") {
        expect(next).toBeNull();
        const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, input.agent.id));
        expect(receipt).toMatchObject({ status: "skipped", reason: "workspace_worktree_requires_project", runId: null });
      } else {
        expect(next).not.toBeNull();
        expect(await readRun(finalRunId!)).toMatchObject(continued
          ? { status: "succeeded", errorCode: null } : { status: "failed", errorCode: "workspace_validation_failed" });
      }
      expect(executed).toHaveBeenCalledTimes(continued ? 1 : 0);
      if (freshExpected) expect((await readIssue(issue.id)).executionWorkspaceId).not.toBe(workspace.id);
      else if (scenario !== "canonical_repaired_git") expect((await readIssue(issue.id)).executionWorkspaceId).toBe(scenario === "binding_changed" ? null : workspace.id);
      expect(await readFile(join(preservedCwd, "saved-review.txt"), "utf8")).toBe("completed snapshot review\n");
      if (scenario === "missing_path") await expect(access(workspace.cwd!)).rejects.toThrow();
    } finally { await heartbeat.drainActiveRunExecutions(); registerServerAdapter(originalAdapter); }
  }, 30_000);

  it("prepares a reused Retry workspace in the task's own git worktree with its uncommitted edits", async () => {
    const { input, issue } = await fixture(true);
    const original = await prepareHeartbeatWorkspace(db, input);
    const workspace = original.persistedExecutionWorkspace!;
    const sourceRunId = input.run.id;
    await writeFile(join(original.executionWorkspace.cwd, "NOTES.md"), "pre-fault work\n");
    const branch = (await execFile("git", ["-C", original.executionWorkspace.cwd, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    await reuse(input, workspace);
    input.task.freshWorkspace = { mode: "reuse_issue_workspace", retryIntentId: input.run.id, sourceRunId,
      workspaceId: workspace.id, cwd: workspace.cwd! };
    const retried = await prepareHeartbeatWorkspace(db, input);
    expect(retried.persistedExecutionWorkspace!.id).toBe(workspace.id);
    expect(retried.executionWorkspace.cwd).toBe(original.executionWorkspace.cwd);
    expect(retried.executionWorkspace.cwd).not.toContain("isolated-workspace-attempts");
    expect(await readFile(join(retried.executionWorkspace.cwd, "NOTES.md"), "utf8")).toBe("pre-fault work\n");
    expect((await execFile("git", ["-C", retried.executionWorkspace.cwd, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe(branch);
    expect(input.task.context.priorWorkspace).toBeUndefined();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(workspace.id);
  }, 30_000);

  it("re-prepares the same fresh attempt after a restart in the directory that run bound (RC-35)", async () => {
    const { input, issue } = await fixture();
    input.policy.useIsolatedTaskDirectory = true;
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: randomUUID(), retainedSourceIds: [] };
    const first = await prepareHeartbeatWorkspace(db, input);
    const workspace = first.persistedExecutionWorkspace!;
    await writeFile(join(workspace.cwd!, "bootstrap.txt"), "written before the restart\n");
    // A restart during bootstrap re-prepares the same run. Its persisted native
    // binding now names the fresh workspace this run already created and bound.
    input.reuse.requestedShouldReuseExisting = true;
    input.reuse.existingExecutionWorkspace = workspace;
    input.reuse.reusableExistingExecutionWorkspace = workspace;
    input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({ issueExecutionWorkspaceId: workspace.id,
      issueExecutionWorkspacePreference: "reuse_existing", existingExecutionWorkspaceStatus: workspace.status });
    const again = await prepareHeartbeatWorkspace(db, input);
    expect(again.executionWorkspace.cwd).toBe(workspace.cwd);
    expect(again.persistedExecutionWorkspace!.id).toBe(workspace.id);
    expect(await readFile(join(again.executionWorkspace.cwd, "bootstrap.txt"), "utf8")).toBe("written before the restart\n");
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(workspace.id);
    // Another run's attempt directory is still not this run's fresh workspace.
    const [other] = await db.insert(heartbeatRuns).values({ companyId: input.run.companyId, agentId: input.agent.id,
      issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    input.run = other;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { workspaceValidation: { reason: "isolated_task_directory_binding_mismatch", issueId: issue.id } },
    });
  });

  it("reuses a successful fresh task attempt for the next ordinary user turn", async () => {
    const { input, issue } = await fixture();
    input.policy.useIsolatedTaskDirectory = true;
    input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    const original = await prepareHeartbeatWorkspace(db, input);
    const workspace = original.persistedExecutionWorkspace!;
    await writeFile(join(workspace.cwd!, "saved-review.txt"), "completed review history\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, input.run.id));
    await reuse(input, workspace);
    input.task.freshWorkspace = null;
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(next.persistedExecutionWorkspace!.id).toBe(workspace.id);
    expect(next.executionWorkspace.cwd).toBe(workspace.cwd);
    expect(await readFile(join(next.executionWorkspace.cwd, "saved-review.txt"), "utf8"))
      .toBe("completed review history\n");
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(workspace.id);
    await reuse(input, workspace);
    input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    input.reuse.existingExecutionWorkspace = null;
    input.reuse.reusableExistingExecutionWorkspace = null;
    input.reuse.requestedShouldReuseExisting = false;
    input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: null, issueExecutionWorkspacePreference: "create_new", existingExecutionWorkspaceStatus: null,
    });
    const replacement = await prepareHeartbeatWorkspace(db, input);
    expect(replacement.executionWorkspace.cwd).not.toBe(workspace.cwd);
    await expect(access(join(replacement.executionWorkspace.cwd, "saved-review.txt"))).rejects.toThrow();
    expect(await readFile(join(workspace.cwd!, "saved-review.txt"), "utf8")).toBe("completed review history\n");
  });

  it.each(["task_binding", "workspace_row", "foreign_issue", "foreign_company", "closed_workspace"])(
    "rejects a retained task attempt after its %s changes", async change => {
      const { input, issue, source } = await fixture();
      input.policy.useIsolatedTaskDirectory = true;
      input.policy.effectiveExecutionWorkspaceMode = "isolated_workspace";
      input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
      input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
        sourceRunId: input.run.id, retainedSourceIds: [] };
      const original = await prepareHeartbeatWorkspace(db, input);
      const workspace = original.persistedExecutionWorkspace!;
      await writeFile(join(workspace.cwd!, "saved-review.txt"), "keep saved work\n");
      await reuse(input, workspace);
      input.task.freshWorkspace = null;
      if (change === "task_binding") await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issue.id));
      if (change === "workspace_row") await db.update(executionWorkspaces).set({ cwd: source }).where(eq(executionWorkspaces.id, workspace.id));
      if (change === "foreign_issue") await db.update(executionWorkspaces).set({ sourceIssueId: null }).where(eq(executionWorkspaces.id, workspace.id));
      if (change === "foreign_company") {
        const [other] = await db.insert(companies).values({ name: "Other workspace company", issuePrefix: "OTH" }).returning();
        await db.update(executionWorkspaces).set({ companyId: other.id }).where(eq(executionWorkspaces.id, workspace.id));
      }
      if (change === "closed_workspace") await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, workspace.id));
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
        resultJson: { workspaceValidation: { reason: "isolated_task_directory_binding_mismatch", issueId: issue.id } },
      });
      expect(await readFile(join(workspace.cwd!, "saved-review.txt"), "utf8")).toBe("keep saved work\n");
    },
  );

  it.each(["muse", "openai_dot", "grok_bot"] as const)("uses private %s controller storage without rebinding task files or preparing repositories", async provider => {
    const { input, issue } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.config.mergedConfig = { provider, cwd: "/task/source/must-not-be-read", workspaceStrategy: { type: "git_worktree" } };
    input.reuse.isDotRun = true;
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun").mockRejectedValue(new Error("Task files must not be adopted"));
    const bind = vi.spyOn(input.services.executionWorkspacesSvc, "bindTaskWorkspace").mockRejectedValue(new Error("Task binding must not change"));
    const repos = vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission").mockRejectedValue(new Error("Repositories must not be prepared"));
    try {
      const result = await prepareHeartbeatWorkspace(db, input);
      expect(result.executionWorkspace.cwd).toContain(provider === "muse" ? "muse-controllers" : "dot-controllers");
      expect(result.persistedExecutionWorkspace).toBeNull();
      expect(result.projectRepositoryPaths).toEqual([]);
      expect((await readIssue(issue.id)).executionWorkspaceId).toBeNull();
      expect(resolve).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(repos).not.toHaveBeenCalled();
      const binding = { companyId: input.agent.companyId, agentId: input.agent.id, bindingId: input.run.id,
        bindingGeneration: 1, acceptByUnixMs: Date.now() + 60_000, expiresAtUnixMs: Date.now() + 600_000 };
      const admitted = buildNativeExecutionInput({ companyId: input.agent.companyId, agentId: input.agent.id,
        runId: input.run.id, provider, ...(provider === "muse" ? { museBinding: binding } : { dotBinding: binding }),
        issue: { id: issue.id, identifier: null, title: issue.title, description: null, workMode: "standard" },
        taskPrompt: "Preserve the admitted controller", normalizedSessionId: input.run.id,
        workspace: { id: input.run.id, cwd: result.executionWorkspace.cwd, repoUrl: null, repoRef: null, branchName: null },
        completionContract: { id: input.run.id, sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
          contract: { revision: "1", objective: "Preserve the controller", criteria: [{ id: "objective", requirement: "Preserve the original checkpoint path" }] } },
        runtimeContext: nativeRuntimeContextFixture(),
      });
      input.reuse.persistedNativeExecutionInput = admitted;
      input.run.runtimeMode = "native";
      input.run.runnerProfileJson = { nativeExecutionInput: admitted };
      input.config.mergedConfig = { provider: "codex" };
      const recovered = await prepareHeartbeatWorkspace(db, input);
      expect(recovered.executionWorkspace.cwd).toBe(result.executionWorkspace.cwd);
      expect(recovered.persistedExecutionWorkspace).toBeNull();
      expect(bind).not.toHaveBeenCalled();
      expect(repos).not.toHaveBeenCalled();

    } finally { resolve.mockRestore(); bind.mockRestore(); repos.mockRestore(); }
  });

  it("persists the workspace and issue binding before acquiring its environment", async () => {
    const { input, source, issue, envOrchestrator } = await fixture();
    input.config.managedAiCredentialIdentity = "account:generation";
    const acquire = envOrchestrator.acquireForRun;
    vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      expect((await readIssue(issue.id)).executionWorkspaceId).toBe(args.persistedExecutionWorkspace?.id);
      expect((await readRun(input.run.id)).contextSnapshot?.executionWorkspaceId).toBe(args.persistedExecutionWorkspace?.id);
      expect(args.managedAiCredentialIdentity).toBe("account:generation");
      return acquire(args);
    });
    const result = await prepareHeartbeatWorkspace(db, input);
    expect(result.executionWorkspace.cwd).toBe(source);
    expect(result.persistedExecutionWorkspace).toMatchObject({ companyId: issue.companyId, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId, mode: "shared_workspace" });
    expect(await leases(input.run.id)).toMatchObject([{ status: "active", executionWorkspaceId: result.persistedExecutionWorkspace!.id }]);
    expect(input.nativeRunnerPreparationSpans.map(span => span.name)).toEqual(["environment.acquire", "environment.workspace.realize"]);
    expect(input.nativeRunnerPreparationSpans.every(span => span.parentName === "task.provider_session")).toBe(true);
    expect(input.controllerLease.assertOwned).toHaveBeenCalledTimes(2);
  });

  it("records workspace steps around real persistence before environment acquisition", async () => {
    const { input, source, issue, envOrchestrator } = await fixture();
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    const acquire = envOrchestrator.acquireForRun;
    vi.spyOn(envOrchestrator, "acquireForRun").mockImplementation(async args => {
      const names = exporter.getFinishedSpans().map(span => span.name);
      expect(names).toContain("heartbeat.prepare.workspace_record_create");
      expect(names).toContain("heartbeat.prepare.workspace_binding");
      expect((await readIssue(issue.id)).executionWorkspaceId).toBe(args.persistedExecutionWorkspace?.id);
      return acquire(args);
    });
    try {
      const result = await prepareHeartbeatWorkspace(db, input);
      expect(result.executionWorkspace.cwd).toBe(source);
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans.map(span => span.name)).toEqual(expect.arrayContaining([
        "heartbeat.prepare.workspace_source_resolution",
        "heartbeat.prepare.workspace_provision_policy",
        "heartbeat.prepare.workspace_base_validation",
        "heartbeat.prepare.workspace_provision",
        "heartbeat.prepare.workspace_operation_binding",
        "heartbeat.prepare.workspace_config_recording",
        "heartbeat.prepare.workspace_repository_admission",
        "heartbeat.prepare.workspace_project_repositories",
      ]));
      for (const span of spans) {
        expect(Object.keys(span.attributes)).toEqual(["paperclip.task.run.run_id"]);
        expect(JSON.stringify(span.attributes)).not.toContain(source);
      }
    } finally {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
      trace.disable();
      await provider.shutdown();
    }
  });

  it("prepares, reuses, and reopens a selected source containing an inaccessible private worktree", async () => {
    const { input, source, issue } = await fixture(true);
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    const [privateIssue] = await db.insert(issues).values({ companyId: issue.companyId,
      title: "Private historical task", visibility: "private", projectId: issue.projectId }).returning();
    const privateCwd = join(source, "private-work");
    await execFile("git", ["-C", source, "worktree", "add", "-b", "historical-private", privateCwd, "main"]);
    await writeFile(join(privateCwd, "confidential.txt"), "Shared OS storage is not task authorization");
    const [privateWorkspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
      name: "Private workspace", sourceIssueId: privateIssue.id, cwd: privateCwd,
      mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree",
      providerRef: privateCwd, branchName: "historical-private", status: "idle" }).returning();
    await db.update(issues).set({ executionWorkspaceId: privateWorkspace.id }).where(eq(issues.id, privateIssue.id));
    const clone = vi.spyOn(managedRepositoryCheckout, "materializeManagedProjectWorkspace");
    const result = await prepareHeartbeatWorkspace(db, input);
    expect(result.executionWorkspace.baseCwd).toBe(source);
    expect(result.persistedExecutionWorkspace!.metadata?.isolatedRemoteSource).toBeUndefined();
    expect(await readFile(join(result.executionWorkspace.cwd, "README.md"), "utf8")).toBe("source content\n");
    expect(clone).not.toHaveBeenCalled();
    await expect(access(isolatedRemoteSourcePath(issue.companyId, issue.id))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(result.executionWorkspace.cwd, "unpublished-work.txt"), "Keep current task edits\n");
    await reuse(input, result.persistedExecutionWorkspace!);
    const resumed = await prepareHeartbeatWorkspace(db, input);
    expect(resumed.persistedExecutionWorkspace!.id).toBe(result.persistedExecutionWorkspace!.id);
    expect(await readFile(join(resumed.executionWorkspace.cwd, "unpublished-work.txt"), "utf8")).toBe("Keep current task edits\n");
    const workspace = resumed.persistedExecutionWorkspace!;
    const cleanup = await cleanupExecutionWorkspaceArtifacts({ workspace,
      projectWorkspace: { cwd: source, cleanupCommand: null }, runCleanupCommands: false });
    expect(cleanup.warnings).toEqual([]);
    await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, workspace.id));
    const reopened = await executionWorkspaceService(db).reopenClosedIsolatedExecutionWorkspaceForIssue({ workspaceId: workspace.id,
      issue: { id: issue.id, companyId: issue.companyId, projectId: issue.projectId },
      actor: { agentId: input.agent.id, actorType: "agent" },
      authorizationActor: { type: "agent", source: "agent_jwt", agentId: input.agent.id, companyId: issue.companyId, runId: input.run.id },
    });
    expect(reopened).toMatchObject({ ok: true });
    expect(await readFile(join(workspace.cwd!, "README.md"), "utf8")).toBe("source content\n");
    expect(await readFile(join(privateCwd, "confidential.txt"), "utf8")).toContain("OS storage");
  });

  it("cleans up a new local worktree after workspace persistence fails", async () => {
    const { input, source, issue } = await fixture(true);
    vi.spyOn(input.services.executionWorkspacesSvc, "create").mockRejectedValueOnce(new Error("Workspace persistence failed"));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("Workspace persistence failed");
    const worktrees = (await execFile("git", ["-C", source, "worktree", "list", "--porcelain"])).stdout;
    expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
    await expect(execFile("git", ["-C", source, "rev-parse", "--verify", `refs/heads/test-${issue.identifier}`])).rejects.toBeDefined();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBeNull();
  });

  it.each(["sandbox", "ssh", "plugin", "local", null] as const)("uses the selected %s placement for controller provisioning", async driver => {
    const { input, source, issue, envOrchestrator } = await fixture(true);
    const marker = join(source, "host-provision-ran");
    const provisionCommand = `printf host > '${marker}'`;
    input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree", provisionCommand, runtimeProvisionCommand: "printf runtime" } };
    const originalConfig = structuredClone(input.config.mergedConfig);
    input.environment.selectedEnvironmentForConfig = driver === null ? null : { ...input.environment.localEnvironment, driver };
    const stopped = new Error("Fixture stops before transport acquisition");
    vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const bound = await readIssue(issue.id);
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, bound.executionWorkspaceId!));
    expect(await readFile(join(workspace.cwd!, "README.md"), "utf8")).toBe("source content\n");
    if (driver === "sandbox" || driver === "ssh" || driver === "plugin") await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(marker, "utf8")).toBe("host");
    expect(input.config.mergedConfig).toEqual(originalConfig);
  });

  it("keeps a plugin workspace ledger across runs without preparing Core repositories", async () => {
    const { input, issue, envOrchestrator, source } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    const guestOnly = join(home, "guest-only", issue.projectId!);
    await db.update(projectWorkspaces).set({ cwd: guestOnly }).where(eq(projectWorkspaces.id, issue.projectWorkspaceId!));
    const copy = vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission").mockRejectedValue(new Error("Core must not prepare repositories"));
    const restoredCopy = vi.spyOn(input.services.executionWorkspacesSvc, "prepareConfiguredRepositoryCopy").mockRejectedValue(new Error("Core must not restore repositories"));
    const stopped = new Error("Plugin realization boundary");
    const realize = vi.spyOn(envOrchestrator, "realizeForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const firstId = (await readIssue(issue.id)).executionWorkspaceId!;
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, firstId));
    expect(workspace).toMatchObject({ cwd: `/workspaces/${issue.projectWorkspaceId}`, strategyType: "project_primary", providerType: "adapter_managed" });
    await reuse(input, toExecutionWorkspace(workspace));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(firstId);
    expect(realize).toHaveBeenCalledTimes(2);
    expect(copy).not.toHaveBeenCalled(); expect(restoredCopy).not.toHaveBeenCalled();
    await expect(access(guestOnly)).rejects.toMatchObject({ code: "ENOENT" });
    input.environment.selectedEnvironmentForConfig = input.environment.localEnvironment;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { reason: "plugin_workspace_owner_mismatch" },
    });
    expect(realize).toHaveBeenCalledTimes(2);
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    const [localWorkspace] = await db.update(executionWorkspaces).set({ providerType: "local_fs", cwd: source, metadata: {} })
      .where(eq(executionWorkspaces.id, firstId)).returning();
    await reuse(input, toExecutionWorkspace(localWorkspace));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { reason: "plugin_workspace_owner_mismatch" },
    });
    expect(realize).toHaveBeenCalledTimes(2);
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
  });

  it("starts a new task directory after the assignee changes plugin environments", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    const [task] = await db.update(issues).set({ projectId: null, projectWorkspaceId: null })
      .where(eq(issues.id, issue.id)).returning();
    input.task.issueRef = task;
    input.task.context = { issueId: task.id };
    input.agent.adapterType = "paperclip_runner";
    const environment = { ...input.environment.localEnvironment, driver: "plugin" as const,
      config: { pluginKey: "test.sandbox", driverKey: "first" } };
    input.environment.selectedEnvironmentForConfig = environment;
    const stopped = new Error("Reached plugin acquisition");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);

    const readWorkspace = async () => (await input.services.executionWorkspacesSvc.getStoredById(
      task.companyId, (await readIssue(task.id)).executionWorkspaceId!))!;
    const first = await readWorkspace();
    expect(first.cwd).toBe(`/workspaces/${task.id}`);
    await reuse(input, first);
    const next = { ...environment, id: randomUUID(), config: { ...environment.config, driverKey: "second" } };
    input.environment.selectedEnvironmentId = next.id;
    input.environment.selectedEnvironmentForConfig = next;
    input.task.workspaceSelection = { version: 1, source: "explicit", selection: { kind: "existing", workspaceId: first.id } };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ resultJson: { reason: "plugin_workspace_owner_mismatch" } });
    expect(acquire).toHaveBeenCalledTimes(1);
    expect((await readWorkspace()).id).toBe(first.id);

    input.task.workspaceSelection = null;
    input.reuse.nativeRecoveryExecutionWorkspaceId = first.id;
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({ resultJson: { reason: "plugin_workspace_owner_mismatch" } });
    expect((await readWorkspace()).id).toBe(first.id);
    input.reuse.nativeRecoveryExecutionWorkspaceId = null;

    // Fail the final issue update inside the binding transaction.
    const bind = input.services.executionWorkspacesSvc.bindTaskWorkspace;
    vi.spyOn(input.services.executionWorkspacesSvc, "bindTaskWorkspace").mockImplementationOnce(
      (companyId, issueId, workspaceId, patch, detachedId) =>
        bind(companyId, issueId, workspaceId, { ...patch, projectWorkspaceId: randomUUID() }, detachedId),
    );
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow();
    expect(await readWorkspace()).toMatchObject({ id: first.id, status: "active" });
    await reuse(input, first);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const second = await readWorkspace();
    expect(second.id).not.toBe(first.id);
    expect(acquire).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedEnvironmentId: next.id, persistedExecutionWorkspace: expect.objectContaining({ id: second.id }),
    }));
    expect(second.metadata?.runnerTaskWorkspaceOwner).toEqual({ agentId: input.agent.id, environmentId: next.id, ...next.config });
    expect(await input.services.executionWorkspacesSvc.getStoredById(task.companyId, first.id)).toMatchObject({
      status: "idle", metadata: { runnerTaskWorkspaceOwner: first.metadata?.runnerTaskWorkspaceOwner },
    });
    await reuse(input, second);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect((await readWorkspace()).id).toBe(second.id);
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it("provisions a separate plugin workspace when a task is reassigned or reviewed by another agent on the same plugin environment", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    const pluginEnvironment = { ...input.environment.localEnvironment, driver: "plugin" as const, config: { pluginKey: "test.computer", driverKey: "tasks" } };
    input.environment.selectedEnvironmentForConfig = pluginEnvironment;
    const stopped = new Error("Plugin realization boundary");
    const realize = vi.spyOn(envOrchestrator, "realizeForRun").mockRejectedValue(stopped);

    // Agent A runs first and binds workspace W_A owned by Agent A.
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    const firstId = (await readIssue(issue.id)).executionWorkspaceId!;
    const [workspaceA] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, firstId));
    expect(workspaceA.metadata?.runnerTaskWorkspaceOwner).toMatchObject({ agentId: input.agent.id, environmentId: pluginEnvironment.id });

    // Create Agent B in the same company on the same plugin environment.
    const [agentB] = await db.insert(agents).values({
      companyId: issue.companyId, name: "Agent B", adapterType: "paperclip_runner", status: "active",
    }).returning();
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId: issue.companyId, agentId: agentB.id, invocationSource: "on_demand", status: "running",
    }).returning();

    // Reviewer case: Agent B reviews Agent A's task (wasIssueAssignee = false).
    await reuse(input, toExecutionWorkspace(workspaceA));
    const reviewerInput: HeartbeatWorkspacePreparationInput = {
      ...input,
      agent: agentB,
      run: runB,
      task: { ...input.task, wasIssueAssignee: false },
    };
    await expect(prepareHeartbeatWorkspace(db, reviewerInput)).rejects.toBe(stopped);
    // Issue stays bound to Agent A's workspace so Agent A's follow-up turns are undisturbed.
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(firstId);
    const afterReview = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, issue.companyId));
    const reviewerWorkspace = afterReview.find(w => w.id !== firstId);
    expect(reviewerWorkspace).toBeDefined();
    expect(reviewerWorkspace!.providerType).toBe("adapter_managed");
    expect(reviewerWorkspace!.metadata?.runnerTaskWorkspaceOwner).toMatchObject({ agentId: agentB.id, environmentId: pluginEnvironment.id });
    await expect(inspectPluginWorkspaceForFinalization(db, undefined, reviewerWorkspace!, agentB.id, runB.id)).resolves.toMatchObject({
      providerType: "adapter_managed", owner: { agentId: agentB.id },
    });

    // Reassignment case: task is reassigned to Agent B (wasIssueAssignee = true).
    await db.update(issues).set({ assigneeAgentId: agentB.id }).where(eq(issues.id, issue.id));
    await reuse(input, toExecutionWorkspace(workspaceA));
    const [runC] = await db.insert(heartbeatRuns).values({
      companyId: issue.companyId, agentId: agentB.id, invocationSource: "assignment", status: "running",
    }).returning();
    const reassignedInput: HeartbeatWorkspacePreparationInput = {
      ...input,
      agent: agentB,
      run: runC,
      task: { ...input.task, wasIssueAssignee: true },
    };
    await expect(prepareHeartbeatWorkspace(db, reassignedInput)).rejects.toBe(stopped);
    const reassignedId = (await readIssue(issue.id)).executionWorkspaceId!;
    expect(reassignedId).not.toBe(firstId);
    const [workspaceB] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, reassignedId));
    expect(workspaceB.providerType).toBe("adapter_managed");
    expect(workspaceB.metadata?.runnerTaskWorkspaceOwner).toMatchObject({ agentId: agentB.id, environmentId: pluginEnvironment.id });
    await expect(inspectPluginWorkspaceForFinalization(db, undefined, workspaceB, agentB.id, runC.id)).resolves.toMatchObject({
      providerType: "adapter_managed", owner: { agentId: agentB.id },
    });
    // Agent A's original workspace record keeps its original owner untouched.
    const [workspaceAAfter] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, firstId));
    expect(workspaceAAfter.metadata?.runnerTaskWorkspaceOwner).toMatchObject({ agentId: input.agent.id });
    // Subsequent run for Agent B reuses Agent B's newly bound workspace cleanly.
    await reuse(reassignedInput, toExecutionWorkspace(workspaceB));
    await expect(prepareHeartbeatWorkspace(db, reassignedInput)).rejects.toBe(stopped);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(reassignedId);
    expect(realize).toHaveBeenCalledTimes(4);
  });

  it("detaches a projectless fresh or default plugin task directory across environments of the same plugin on reassignment and environment switch", async () => {
    const { input, issue, envOrchestrator } = await fixture();
    const [task] = await db.update(issues).set({
      projectId: null,
      projectWorkspaceId: null,
      executionWorkspaceSettings: { mode: "isolated_workspace" },
      executionWorkspacePreference: "reuse_existing",
    }).where(eq(issues.id, issue.id)).returning();
    input.task.issueRef = task;
    input.task.context = { issueId: task.id };
    input.agent.adapterType = "paperclip_runner";

    const environmentsSvc = environmentService(db);
    const instanceSettingsSvc = instanceSettingsService(db);
    const env1 = (await environmentsSvc.getById(
      (await environmentsSvc.create({
        name: `Computer ${task.id}`, driver: "plugin", status: "active", envVars: {},
        config: { pluginKey: "test.computer", driverKey: "tasks" },
      })).id,
    ))!;
    const env2 = (await environmentsSvc.getById(
      (await environmentsSvc.create({
        name: `Sandbox ${task.id}`, driver: "plugin", status: "active", envVars: {},
        config: { pluginKey: "test.computer", driverKey: "unikraft-tasks" },
      })).id,
    ))!;
    const env3 = (await environmentsSvc.getById(
      (await environmentsSvc.create({
        name: `Daytona ${task.id}`, driver: "plugin", status: "active", envVars: {},
        config: { pluginKey: "test.computer", driverKey: "daytona-tasks" },
      })).id,
    ))!;
    const otherPluginEnv = (await environmentsSvc.getById(
      (await environmentsSvc.create({
        name: `Other Plugin ${task.id}`, driver: "plugin", status: "active", envVars: {},
        config: { pluginKey: "other.plugin", driverKey: "tasks" },
      })).id,
    ))!;

    // Seed a bound fresh plugin task directory owned by Agent A on env1.
    const freshId = randomUUID();
    const freshOwner = { agentId: input.agent.id, environmentId: env1.id, pluginKey: "test.computer", driverKey: "tasks" };
    const [freshWs] = await db.insert(executionWorkspaces).values({
      id: freshId,
      companyId: task.companyId,
      sourceIssueId: task.id,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "Fresh task workspace",
      status: "active",
      providerType: "adapter_managed",
      cwd: `/workspaces/${freshId}`,
      metadata: {
        runnerTaskWorkspaceOwner: freshOwner,
        runnerTaskFreshWorkspace: {
          attemptId: freshId,
          sourceRunId: input.run.id,
          previousWorkspaceId: null,
          recoverySnapshots: [],
        },
      },
    }).returning();
    await db.update(issues).set({ executionWorkspaceId: freshId }).where(eq(issues.id, task.id));

    const [agentB] = await db.insert(agents).values({
      companyId: task.companyId, name: "Agent B", adapterType: "paperclip_runner", status: "active",
      defaultEnvironmentId: env2.id,
    }).returning();
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId: task.companyId, agentId: agentB.id, issueId: task.id, invocationSource: "assignment", status: "running",
    }).returning();

    const stopped = new Error("Reached plugin acquisition");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);

    const makeAgentBInput = async (overrides?: {
      wasIssueAssignee?: boolean;
      env?: typeof env2;
      workspaceSelection?: HeartbeatWorkspacePreparationInput["task"]["workspaceSelection"];
      nativeRecoveryExecutionWorkspaceId?: string | null;
      workspace?: ReturnType<typeof toExecutionWorkspace>;
    }): Promise<HeartbeatWorkspacePreparationInput> => {
      const ws = overrides?.workspace ?? toExecutionWorkspace(freshWs);
      const env = overrides?.env ?? env2;
      await reuse(input, ws);
      const currentIssue = await readIssue(task.id);
      return {
        ...input,
        agent: { ...agentB, defaultEnvironmentId: env.id },
        run: runB,
        task: {
          ...input.task,
          issueRef: currentIssue,
          wasIssueAssignee: overrides?.wasIssueAssignee ?? true,
          workspaceSelection: overrides?.workspaceSelection ?? null,
        },
        environment: {
          ...input.environment,
          selectedEnvironmentId: env.id,
          selectedEnvironmentForConfig: env,
        },
        reuse: {
          ...input.reuse,
          nativeRecoveryExecutionWorkspaceId: overrides?.nativeRecoveryExecutionWorkspaceId ?? null,
        },
      };
    };

    const runThroughEnvironmentSelection = async (params: {
      env: typeof env2;
      wasIssueAssignee: boolean;
    }) => {
      const currentIssue = await readIssue(task.id);
      const agentRow = { ...agentB, defaultEnvironmentId: params.env.id };
      const issueSettings = currentIssue.executionWorkspaceSettings ?? { mode: "isolated_workspace" as const };
      const mode = "isolated_workspace" as const;
      const sourceWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
        agentConfig: (agentRow.adapterConfig ?? {}) as Record<string, unknown>,
        projectPolicy: null,
        issueSettings,
        mode,
        legacyUseProjectWorkspace: null,
      });
      const selection = await selectHeartbeatEnvironment(db, {
        run: runB,
        agent: agentRow,
        task: {
          issueRef: currentIssue,
          issueContext: currentIssue,
          issueId: currentIssue.id,
          context: { issueId: currentIssue.id },
          executionProjectId: null,
          workspaceProjectContext: { hasWorkspace: false },
          boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: false,
          taskWorkspaceIntent: currentIssue.workspaceSelection,
          responsibleUserId: null,
        },
        policy: {
          trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
          isolatedWorkspacesEnabled: true,
          projectExecutionWorkspacePolicy: null,
          issueExecutionWorkspaceSettings: issueSettings,
          requestedExecutionWorkspaceMode: mode,
        },
        config: {
          config: (agentRow.adapterConfig ?? {}) as Record<string, unknown>,
          sourceWorkspaceConfig,
          issueAssigneeOverrides: null,
        },
        services: {
          environmentsSvc,
          executionWorkspacesSvc: executionWorkspaceService(db),
          instanceSettings: instanceSettingsSvc,
          findSharedWorkspaceHolder: async () => null,
          findExecutionWorkspaceHolder: async () => null,
        },
      });
      const { mergedConfig, configSnapshot } = buildHeartbeatWorkspaceConfiguration(
        sourceWorkspaceConfig,
        {
          trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
          useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
          explicitTaskDirectory: selection.explicitTaskDirectory,
          requestedExecutionWorkspaceMode: mode,
        },
        selection.selectedEnvironmentId,
      );
      await expect(prepareHeartbeatWorkspace(db, {
        ...input,
        agent: agentRow,
        run: runB,
        task: {
          ...input.task,
          issueRef: currentIssue,
          issueId: currentIssue.id,
          wasIssueAssignee: params.wasIssueAssignee,
          context: { issueId: currentIssue.id },
          workspaceSelection: currentIssue.workspaceSelection,
        },
        policy: {
          ...input.policy,
          effectiveExecutionWorkspaceMode: selection.effectiveExecutionWorkspaceMode,
          requestedExecutionWorkspaceMode: mode,
          useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
          nativeChatWorkspaceScope: selection.nativeChatWorkspaceScope,
          projectExecutionWorkspacePolicy: null,
          issueExecutionWorkspaceSettings: issueSettings,
          executionPolicy: selection.executionPolicy,
        },
        reuse: {
          ...input.reuse,
          existingExecutionWorkspace: selection.existingExecutionWorkspace,
          reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
          requestedShouldReuseExisting: selection.requestedShouldReuseExisting,
          workspaceReuseRequest: selection.workspaceReuseRequest,
          nativeRecoveryExecutionWorkspaceId: selection.nativeRecoveryExecutionWorkspaceId,
          persistedNativeExecutionInput: selection.persistedNativeExecutionInput,
        },
        environment: {
          ...input.environment,
          localEnvironment: selection.localEnvironment,
          selectedEnvironmentId: selection.selectedEnvironmentId,
          selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig,
          environmentResolution: selection.environmentResolution,
        },
        config: {
          ...input.config,
          mergedConfig,
          configSnapshot,
        },
      })).rejects.toBe(stopped);
      return selection;
    };

    // Safety: explicit selection, immutable recovery, different plugin, and malformed fresh metadata still fail closed.
    // An ordinary run that cannot take over the workspace saved in env1 names the owner repair.
    const savedInEnv1 = (env: typeof env2) => ({
      code: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "retained_workspace_environment_incompatible",
        executionWorkspaceId: freshId, environmentId: env.id, retainedEnvironmentId: env1.id, retainedByAnotherAgent: true } },
    });
    await expect(prepareHeartbeatWorkspace(db, await makeAgentBInput({
      workspaceSelection: { version: 1, source: "explicit", selection: { kind: "existing", workspaceId: freshId } },
    }))).rejects.toMatchObject({ resultJson: { reason: "plugin_workspace_owner_mismatch" } });
    await expect(prepareHeartbeatWorkspace(db, await makeAgentBInput({
      nativeRecoveryExecutionWorkspaceId: freshId,
    }))).rejects.toMatchObject({ resultJson: { reason: "plugin_workspace_owner_mismatch" } });
    await expect(prepareHeartbeatWorkspace(db, await makeAgentBInput({
      env: otherPluginEnv,
    }))).rejects.toMatchObject(savedInEnv1(otherPluginEnv));
    await expect(prepareHeartbeatWorkspace(db, await makeAgentBInput({
      workspace: {
        ...toExecutionWorkspace(freshWs),
        metadata: {
          runnerTaskWorkspaceOwner: freshOwner,
          runnerTaskFreshWorkspace: { attemptId: randomUUID(), sourceRunId: input.run.id, previousWorkspaceId: null, recoverySnapshots: [] },
        },
      },
    }))).rejects.toMatchObject(savedInEnv1(env2));
    expect(acquire).not.toHaveBeenCalled();

    // Reviewer case on env2 via selectHeartbeatEnvironment: Agent B gets an isolated task directory; Agent A's workspace remains active and bound to the issue.
    const reviewerSelection = await runThroughEnvironmentSelection({ env: env2, wasIssueAssignee: false });
    expect(reviewerSelection.useIsolatedTaskDirectory).toBe(true);
    expect((await readIssue(task.id)).executionWorkspaceId).toBe(freshId);
    expect((await input.services.executionWorkspacesSvc.getStoredById(task.companyId, freshId))?.status).toBe("active");

    // Reassignment case on env2 via selectHeartbeatEnvironment: detaches Agent A's fresh task directory, marks it idle, and binds a new workspace for Agent B.
    await db.update(issues).set({ assigneeAgentId: agentB.id }).where(eq(issues.id, task.id));
    const reassignedSelection = await runThroughEnvironmentSelection({ env: env2, wasIssueAssignee: true });
    expect(reassignedSelection.useIsolatedTaskDirectory).toBe(true);
    const agentBWorkspaceId = (await readIssue(task.id)).executionWorkspaceId!;
    expect(agentBWorkspaceId).not.toBe(freshId);
    const agentBWorkspace = (await input.services.executionWorkspacesSvc.getStoredById(task.companyId, agentBWorkspaceId))!;
    expect(agentBWorkspace.metadata?.runnerTaskWorkspaceOwner).toEqual({
      agentId: agentB.id, environmentId: env2.id, pluginKey: "test.computer", driverKey: "unikraft-tasks",
    });
    expect(await input.services.executionWorkspacesSvc.getStoredById(task.companyId, freshId)).toMatchObject({
      status: "idle",
      metadata: { runnerTaskWorkspaceOwner: freshOwner },
    });

    // Follow-up run for Agent B on env2 reuses Agent B's newly bound workspace cleanly.
    const followUpSelection = await runThroughEnvironmentSelection({ env: env2, wasIssueAssignee: true });
    expect(followUpSelection.useIsolatedTaskDirectory).toBe(true);
    expect((await readIssue(task.id)).executionWorkspaceId).toBe(agentBWorkspaceId);

    // Same-agent environment switch (env2 -> env3) from a fresh plugin task directory also detaches cleanly.
    const freshBId = randomUUID();
    const freshBOwner = { agentId: agentB.id, environmentId: env2.id, pluginKey: "test.computer", driverKey: "unikraft-tasks" };
    await db.insert(executionWorkspaces).values({
      id: freshBId,
      companyId: task.companyId,
      sourceIssueId: task.id,
      mode: "isolated_workspace",
      strategyType: "project_primary",
      name: "Fresh task workspace",
      status: "active",
      providerType: "adapter_managed",
      cwd: `/workspaces/${freshBId}`,
      metadata: {
        runnerTaskWorkspaceOwner: freshBOwner,
        runnerTaskFreshWorkspace: {
          attemptId: freshBId,
          sourceRunId: runB.id,
          previousWorkspaceId: agentBWorkspaceId,
          recoverySnapshots: [],
        },
      },
    });
    await db.update(issues).set({ executionWorkspaceId: freshBId }).where(eq(issues.id, task.id));
    const env3Selection = await runThroughEnvironmentSelection({ env: env3, wasIssueAssignee: true });
    expect(env3Selection.useIsolatedTaskDirectory).toBe(true);
    const env3WorkspaceId = (await readIssue(task.id)).executionWorkspaceId!;
    expect(env3WorkspaceId).not.toBe(freshBId);
    expect((await input.services.executionWorkspacesSvc.getStoredById(task.companyId, env3WorkspaceId))?.metadata?.runnerTaskWorkspaceOwner).toEqual({
      agentId: agentB.id, environmentId: env3.id, pluginKey: "test.computer", driverKey: "daytona-tasks",
    });
    expect(await input.services.executionWorkspacesSvc.getStoredById(task.companyId, freshBId)).toMatchObject({
      status: "idle",
      metadata: { runnerTaskWorkspaceOwner: freshBOwner },
    });
  });

  it.each(["services", "fresh"] as const)("rejects unsupported %s before plugin workspace preparation or acquisition", async mode => {
    const { input, envOrchestrator } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    if (mode === "services") input.config.mergedConfig.workspaceRuntime = { services: [{ name: "preview", command: "must-not-run-on-core" }] };
    else input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: input.run.id,
      sourceRunId: input.run.id, retainedSourceIds: [] };
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      resultJson: { reason: mode === "services" ? "plugin_workspace_services_unsupported" : "fresh_workspace_storage_unsupported" },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });

  it("admits the metadata-only agent-default strategy for a plugin workspace", async () => {
    const { input, envOrchestrator } = await fixture();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    input.policy.requestedExecutionWorkspaceMode = "agent_default";
    input.policy.effectiveExecutionWorkspaceMode = "agent_default";
    const stopped = new Error("Plugin agent-default admission reached");
    const realize = vi.spyOn(envOrchestrator, "realizeForRun").mockRejectedValue(stopped);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect(realize).toHaveBeenCalledWith(expect.objectContaining({ executionWorkspace: expect.objectContaining({ strategy: "adapter_managed", cwd: `/workspaces/${input.task.issueId}` }),
      persistedExecutionWorkspace: expect.objectContaining({ strategyType: "adapter_managed", providerType: "adapter_managed" }) }));
  });

  it("rejects Core Git worktree preparation for a plugin-owned workspace", async () => {
    const { input, envOrchestrator } = await fixture(true);
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed", resultJson: { reason: "plugin_workspace_strategy_unsupported" },
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it("names incompatible Core project storage when a storage-plugin environment refuses a Core Git worktree", async () => {
    const { input, issue, envOrchestrator } = await fixture(true);
    const coreProjectId = issue.projectId!;
    const coreProjectWorkspaceId = issue.projectWorkspaceId!;
    const storage = await createPluginWorkspaceFixture(db, input.agent.companyId);
    const [plugin] = await db.select().from(plugins).where(eq(plugins.id, storage.pluginId));
    await db.update(plugins).set({
      manifestJson: {
        ...plugin.manifestJson,
        capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true, displayName: "Agent Computer", configSchema: { type: "object", properties: {} } }],
      },
    }).where(eq(plugins.id, storage.pluginId));
    const [pluginProject] = await db.insert(projects).values({
      companyId: input.agent.companyId,
      name: "Plugin-storage project",
      executionWorkspacePolicy: { enabled: true, storageProviderPluginId: storage.pluginId },
    }).returning();
    await db.update(issues).set({
      projectId: pluginProject.id,
      projectWorkspaceId: coreProjectWorkspaceId,
      workspaceSelection: { version: 1, source: "project", selection: { kind: "configured_source", mode: "managed_isolated", projectWorkspaceId: coreProjectWorkspaceId } },
    }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, projectId: pluginProject.id, projectWorkspaceId: coreProjectWorkspaceId };
    input.task.workspaceSelection = { version: 1, source: "project", selection: { kind: "configured_source", mode: "managed_isolated", projectWorkspaceId: coreProjectWorkspaceId } };
    input.task.context = { issueId: issue.id, projectId: pluginProject.id };
    input.agent.adapterType = "paperclip_runner";
    const pluginEnvironment = {
      ...input.environment.localEnvironment,
      id: randomUUID(),
      name: "Agent Computer",
      driver: "plugin" as const,
      config: { pluginKey: plugin.pluginKey, driverKey: "tasks", driverConfig: {} },
    };
    input.environment.selectedEnvironmentId = pluginEnvironment.id;
    input.environment.selectedEnvironmentForConfig = pluginEnvironment;
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");

    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      name: "ConfigurationIncompleteFailure",
      code: "configuration_incomplete",
      message: `This project's workspace storage (Core / local) does not support the environment "Agent Computer". Use an agent in a compatible environment, or choose a workspace source from a project for this environment.`,
      resultJson: {
        configurationIncomplete: {
          reason: "project_storage_environment_incompatible",
          companyId: input.agent.companyId,
          agentId: input.agent.id,
          issueId: issue.id,
          projectId: coreProjectId,
          storageProviderPluginId: null,
          environmentId: pluginEnvironment.id,
          fingerprint: `project_storage_environment:core:${pluginEnvironment.id}`,
          actionUrl: `/agents/${input.agent.id}/runtime`,
        },
      },
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, input.agent.companyId))).toHaveLength(0);

    await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, storage.pluginId));
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { reason: "plugin_workspace_strategy_unsupported" },
    });

    await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, storage.pluginId));
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null, workspaceSelection: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...issue, projectId: null, projectWorkspaceId: null };
    input.task.workspaceSelection = null;
    input.task.context = { issueId: issue.id };
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { reason: "plugin_workspace_strategy_unsupported" },
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each(["fresh_retry", "project_primary"] as const)(
    "refuses a %s run for a Core-storage project on a storage-plugin environment without reserving an empty workspace",
    async scenario => {
      const { input, issue, envOrchestrator } = await fixture(scenario === "fresh_retry");
      const storage = await createPluginWorkspaceFixture(db, input.agent.companyId);
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, storage.pluginId));
      await db.update(plugins).set({
        manifestJson: {
          ...plugin.manifestJson,
          capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
          environmentDrivers: [{
            driverKey: "tasks", supportsTasks: true, freshWorkspaceVersion: 1,
            displayName: "Agent Computer", configSchema: { type: "object", properties: {} },
          }],
        },
      }).where(eq(plugins.id, storage.pluginId));
      input.agent.adapterType = "paperclip_runner";
      const pluginEnvironment = {
        ...input.environment.localEnvironment,
        id: randomUUID(),
        name: "Agent Computer",
        driver: "plugin" as const,
        config: { pluginKey: plugin.pluginKey, driverKey: "tasks", driverConfig: {} },
      };
      input.environment.selectedEnvironmentId = pluginEnvironment.id;
      input.environment.selectedEnvironmentForConfig = pluginEnvironment;
      if (scenario === "fresh_retry") {
        input.task.freshWorkspace = {
          mode: "fresh_isolated_workspace", retryIntentId: input.run.id, sourceRunId: input.run.id, retainedSourceIds: [],
        };
      } else {
        input.policy.requestedExecutionWorkspaceMode = "shared_workspace";
        input.policy.effectiveExecutionWorkspaceMode = "shared_workspace";
        input.config.mergedConfig = { workspaceStrategy: { type: "project_primary" } };
      }
      const acquire = vi.spyOn(envOrchestrator, "acquireForRun");

      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
        name: "ConfigurationIncompleteFailure",
        code: "configuration_incomplete",
        resultJson: {
          configurationIncomplete: {
            reason: "project_storage_environment_incompatible",
            projectId: issue.projectId,
            storageProviderPluginId: null,
            environmentId: pluginEnvironment.id,
          },
        },
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, input.agent.companyId))).toHaveLength(0);
      expect((await readIssue(issue.id)).executionWorkspaceId).toBeNull();
    },
  );

  it.each([true, false])("forwards only authorized plugin project IDs without staging (remote enabled: %s)", async enabled => {
    const { input, issue, envOrchestrator } = await fixture();
    vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "true");
    vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC_REMOTE", String(enabled));
    input.agent = { ...input.agent, adapterType: "paperclip_runner" };
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment, driver: "plugin" };
    const [readable, privateProject] = await db.insert(projects).values([
      { companyId: issue.companyId, name: "Readable reference" },
      { companyId: issue.companyId, name: "Private reference", visibility: "private" },
    ]).returning();
    const unavailableCwd = join(home, readable.id, "must-not-stage");
    await db.insert(projectWorkspaces).values({ companyId: issue.companyId, projectId: readable.id, name: "Provider-only storage", cwd: unavailableCwd });
    await db.update(issues).set({ description: [readable, privateProject].map(project => `[project](${buildProjectMentionHref(project.id)})`).join(" ") }).where(eq(issues.id, issue.id));
    const stopped = new Error("Fixture reached plugin realization");
    const acquire=vi.spyOn(envOrchestrator,"acquireForRun");
    const realize = vi.spyOn(envOrchestrator, "realizeForRun").mockRejectedValue(stopped);
    try {
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
      expect(realize).toHaveBeenCalledWith(expect.objectContaining({
        runnerTaskProjectIds: enabled ? [issue.projectId, readable.id] : undefined,
        executionWorkspace: expect.objectContaining({ additionalWorkspaces: [] }),
      }));
      expect(acquire).toHaveBeenCalledWith(expect.objectContaining({runnerTaskProjectIds:
        enabled ? [issue.projectId,readable.id] : [issue.projectId]}));
      await expect(access(unavailableCwd)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      acquire.mockRestore();
      vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "true");
      vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC_REMOTE", "true");
    }
  });

  it("checks current repository admission before publishing configured sibling repositories", async () => {
    const { input, source, issue } = await fixture();
    await db.insert(projectWorkspaces).values({ companyId: issue.companyId, projectId: issue.projectId!,
      name: "Sibling repository", repoUrl: pathToFileURL(source).href });
    vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission")
      .mockRejectedValue(new Error("Current run identity is unavailable"));
    const acquire = vi.spyOn(input.services.envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("Current run identity is unavailable");
    await expect(access(join(source, ".paperclip-repositories"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(acquire).not.toHaveBeenCalled();
  });

  it("rechecks current binding after configured clone and before publication", async () => {
    const { input, source, issue } = await fixture();
    await db.insert(projectWorkspaces).values({ companyId: issue.companyId, projectId: issue.projectId!,
      name: "Sibling repository", repoUrl: pathToFileURL(source).href });
    const namespace = join(source, ".paperclip-repositories");
    const guard = vi.spyOn(input.services.executionWorkspacesSvc, "assertTaskRepositoryPublicationAllowed")
      .mockImplementation(async () => {
        expect(await readdir(namespace)).toEqual([]);
        throw new Error("Task binding changed during clone");
      });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("Task binding changed during clone");
    expect(guard).toHaveBeenCalledOnce();
    expect(await readdir(namespace)).toEqual([]);
    expect(await leases(input.run.id)).toEqual([]);
  });

  it("rejects a configured sibling copy when its source disappears before publication", async () => {
    const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    try {
      const { input, source, issue } = await fixture();
      const sibling = source + "-private-sibling";
      await execFile("git", ["clone", "--no-hardlinks", source, sibling]);
      await writeFile(join(sibling, "private.txt"), "PRIVATE_SIBLING_STAGING_BYTES");
      const [privateIssue] = await db.insert(issues).values({ companyId: issue.companyId, title: "Private sibling owner",
        visibility: "private", responsibleUserId: "private-owner" }).returning();
      const [privateWorkspace] = await db.insert(executionWorkspaces).values({ companyId: issue.companyId,
        name: "Private sibling", projectId: null, sourceIssueId: privateIssue.id, cwd: sibling,
        providerType: "local_fs", strategyType: "project_primary", mode: "shared_workspace", status: "active" }).returning();
      await db.insert(issueAccessGrants).values({ issueId: privateIssue.id, subjectType: "agent", subjectId: input.agent.id, source: "explicit" });
      const [configured] = await db.insert(projectWorkspaces).values({ companyId: issue.companyId, projectId: issue.projectId!,
        name: "Private sibling", cwd: sibling, repoUrl: pathToFileURL(sibling).href }).returning();
      const namespace = join(source, ".paperclip-repositories");
      const originalPrepare = input.services.executionWorkspacesSvc.prepareConfiguredRepositoryCopy;
      const prepare = vi.spyOn(input.services.executionWorkspacesSvc, "prepareConfiguredRepositoryCopy").mockImplementation(async args => {
        const recheck = await originalPrepare(args);
        return async () => {
          const candidates = await readdir(namespace);
          expect(candidates).toHaveLength(1);
          expect(candidates[0]).toContain(".clone-");
          expect(await readFile(join(namespace, candidates[0]!, "private.txt"), "utf8")).toBe("PRIVATE_SIBLING_STAGING_BYTES");
          const retained = await db.select().from(executionWorkspaceRepositoryAccess).where(eq(executionWorkspaceRepositoryAccess.companyId, issue.companyId));
          expect(retained).toEqual([]);
          await rename(sibling, sibling + "-moved");
          await db.update(projectWorkspaces).set({ cwd: sibling + "-moved" }).where(eq(projectWorkspaces.id, configured.id));
          await recheck();
        };
      });
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow(/ENOENT|unavailable|inaccessible|no longer/i);
      expect(prepare).toHaveBeenCalledOnce();
      expect(await readdir(namespace)).toEqual([]);
      expect(await leases(input.run.id)).toEqual([]);
      await db.delete(issueAccessGrants).where(eq(issueAccessGrants.issueId, privateIssue.id));

    } finally {
      vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", previousPrivacyMode);
    }
  });

  it.each(["file://untrusted-host/private/repository", "file:///private%2Frepository", "file:///private/repository?other", "file:///private/repository#other"])("rejects malformed local repository URL before source access: %s", async repoUrl => {
    const { source, issue } = await fixture();
    const prepareLocalSource = vi.fn();
    await expect(prepareProjectRepositoryWorkspaces({ cwd: source, anchorRepoUrl: null,
      workspaces: [{ id: issue.projectWorkspaceId!, repoUrl, repoRef: null, cwd: null }], prepareLocalSource })).rejects.toThrow();
    expect(prepareLocalSource).not.toHaveBeenCalled();
    expect(await readdir(join(source, ".paperclip-repositories"))).toEqual([]);
  });

  it("persists and reuses task-owned files without adopting the organizational project as their source", async () => {
    const { input, issue } = await fixture();
    await db.update(issues).set({ projectWorkspaceId: null,
      workspaceSelection: { version: 1, source: "explicit", selection: { kind: "task_directory" } },
    }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    const bind = vi.spyOn(input.services.executionWorkspacesSvc, "bindTaskWorkspace");
    const first = await prepareHeartbeatWorkspace(db, input);
    expect(first.persistedExecutionWorkspace).toMatchObject({ projectId: null, projectWorkspaceId: null, sourceIssueId: issue.id });
    expect(bind).toHaveBeenCalled();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(first.persistedExecutionWorkspace!.id);
    await writeFile(join(first.executionWorkspace.cwd, "retained.txt"), "task files");
    const [organization] = await db.insert(projects).values({ companyId: issue.companyId, name: "New organization" }).returning();
    await db.update(issues).set({ projectId: organization.id }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    await reuse(input, first.persistedExecutionWorkspace!);
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(next.persistedExecutionWorkspace).toMatchObject({ id: first.persistedExecutionWorkspace!.id, projectId: null });
    expect(next.executionWorkspace.cwd).toBe(first.executionWorkspace.cwd);
    expect(await readFile(join(next.executionWorkspace.cwd, "retained.txt"), "utf8")).toBe("task files");
    expect((await readIssue(issue.id)).projectId).toBe(organization.id);
  });

  it("retains task-directory provenance through shared workspace preparation", async () => {
    const { input, issue, source } = await fixture();
    await db.update(issues).set({ projectId: null, projectWorkspaceId: null,
      workspaceSelection: { version: 1, source: "explicit", selection: { kind: "task_directory" } },
    }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    input.task.context = { issueId: issue.id };
    const first = await prepareHeartbeatWorkspace(db, input);
    expect(first.executionWorkspace.source).toBe("task_session");
    expect(first.persistedExecutionWorkspace).toMatchObject({ mode: "shared_workspace", strategyType: "project_primary",
      sourceIssueId: issue.id, projectId: null, projectWorkspaceId: null, repoUrl: null, metadata: { source: "task_session" } });
    await mkdir(join(first.executionWorkspace.cwd, ".git", "info"), { recursive: true });
    await writeFile(join(first.executionWorkspace.cwd, ".git", "info", "exclude"), "/.paperclip-repositories/\n");
    await writeFile(join(first.executionWorkspace.cwd, "original-context.txt"), "Preserve the original task bytes\n");
    await db.update(issues).set({ executionRunId: input.run.id }).where(eq(issues.id, issue.id));
    const taskRepositories = executionWorkspaceService(db);
    const receipt = await taskRepositories.requestTaskRepository({ companyId: issue.companyId, issueId: issue.id,
      actor: { type: "board", source: "local_implicit", userId: "local-board" },
      request: { repository: { kind: "url", url: "https://github.com/public/source" }, requestKey: "retained-task-directory" } });
    const materialize = managedRepositoryCheckout.materializeManagedProjectWorkspace;
    vi.spyOn(managedRepositoryCheckout, "materializeManagedProjectWorkspace").mockImplementation((cwd, options) =>
      materialize(cwd, { ...options, localSource: source }));
    await reuse(input, first.persistedExecutionWorkspace!);
    await db.update(issues).set({ executionRunId: input.run.id }).where(eq(issues.id, issue.id));
    input.task.issueRef = await readIssue(issue.id);
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(next.executionWorkspace.source).toBe("task_session");
    expect(next.persistedExecutionWorkspace!.metadata?.source).toBe("task_session");
    expect(next.persistedExecutionWorkspace!.id).toBe(first.persistedExecutionWorkspace!.id);
    expect(await readFile(join(next.executionWorkspace.cwd, "original-context.txt"), "utf8")).toBe("Preserve the original task bytes\n");
    const [repository] = await taskRepositories.listTaskRepositories(issue.companyId, next.persistedExecutionWorkspace!.id);
    expect(repository).toMatchObject({ id: receipt.operationId, state: "ready" });
    expect(await readFile(join(next.executionWorkspace.cwd, repository.relativePath, "README.md"), "utf8")).toBe("source content\n");
  });

  it("creates a real isolated worktree and reuses its recorded workspace", async () => {
    const { input, source, issue } = await fixture(true);
    const first = await prepareHeartbeatWorkspace(db, input);
    expect(first.executionWorkspace.cwd).not.toBe(source);
    expect(await readFile(join(first.executionWorkspace.cwd, "README.md"), "utf8")).toBe("source content\n");
    expect(await readIssue(issue.id)).toMatchObject({ executionWorkspaceId: first.persistedExecutionWorkspace!.id, executionWorkspacePreference: "reuse_existing" });
    await writeFile(join(first.executionWorkspace.cwd, "retained.txt"), "keep this work");
    await reuse(input, first.persistedExecutionWorkspace!);
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(next.reusedExecutionWorkspace).toMatchObject({ cwd: first.executionWorkspace.cwd });
    expect(next.persistedExecutionWorkspace!.id).toBe(first.persistedExecutionWorkspace!.id);
    expect(await readFile(join(next.executionWorkspace.cwd, "retained.txt"), "utf8")).toBe("keep this work");
  });

  it("keeps the admitted recovery workspace when the issue now points elsewhere", async () => {
    const { input, issue } = await fixture(true);
    const first = await prepareHeartbeatWorkspace(db, input);
    await reuse(input, first.persistedExecutionWorkspace!);
    await db.update(issues).set({ executionWorkspaceId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: null, projectWorkspaceId: null };
    input.reuse.nativeRecoveryExecutionWorkspaceId = first.persistedExecutionWorkspace!.id;
    await persistRecoveryInput(input, first.persistedExecutionWorkspace!.id, first.executionWorkspace.cwd);
    const anchor = vi.spyOn(input.services, "resolveReusedGitWorkspaceAnchor");
    const prepareRepositories = vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission");
    const reserveRoot = vi.spyOn(input.services.executionWorkspacesSvc, "assertTaskRepositoryRecoveryBinding");
    const next = await prepareHeartbeatWorkspace(db, input);
    expect(reserveRoot).toHaveBeenCalledWith({ companyId: issue.companyId, issueId: issue.id,
      workspaceId: first.persistedExecutionWorkspace!.id, cwd: first.executionWorkspace.cwd,
      agentId: input.agent.id, runId: input.run.id });
    expect(prepareRepositories).not.toHaveBeenCalled();
    expect(next.persistedExecutionWorkspace!.id).toBe(first.persistedExecutionWorkspace!.id);
    expect(anchor).toHaveBeenCalledWith(expect.objectContaining({ immutableNativeBinding: true, explicitProjectWorkspaceId: first.persistedExecutionWorkspace!.projectWorkspaceId }));
    expect(await readIssue(issue.id)).toMatchObject({ executionWorkspaceId: null, projectWorkspaceId: null });
  });

  it.each([
    { transport: "local", descriptor: "absent" },
    { transport: "ssh", descriptor: "absent" },
    { transport: "task", descriptor: "absent" },
    { transport: "daytona", descriptor: "valid" },
    { transport: "daytona", descriptor: "absent" },
    { transport: "daytona", descriptor: "corrupt" },
  ] as const)("validates the admitted host binding for $transport recovery with $descriptor descriptor", async ({ transport, descriptor }) => {
    const { input, issue } = await fixture(true);
    const first = await prepareHeartbeatWorkspace(db, input);
    await reuse(input, first.persistedExecutionWorkspace!);
    await db.update(issues).set({ executionWorkspaceId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: null, projectWorkspaceId: null };
    input.reuse.nativeRecoveryExecutionWorkspaceId = first.persistedExecutionWorkspace!.id;
    const admittedRoot = join(home, `admitted-${input.run.id}`);
    await mkdir(admittedRoot);
    const remoteCwd = "/remote/admitted-task";
    await persistRecoveryInput(input, first.persistedExecutionWorkspace!.id, transport === "local" ? admittedRoot : remoteCwd);
    const target: AdapterExecutionTarget = transport === "local" ? { kind: "local" }
      : transport === "ssh" ? { kind: "remote", transport: "ssh", remoteCwd,
        spec: { host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: remoteCwd,
          privateKey: null, knownHosts: null, strictHostKeyChecking: true, remoteCwd } }
      : { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd,
          ...(transport === "task" ? { runnerTask: vi.fn() } : {}) };
    const realize = input.services.envOrchestrator.realizeForRun;
    vi.spyOn(input.services.envOrchestrator, "realizeForRun").mockImplementation(async args => ({
      ...await realize(args), executionTarget: target,
    }));
    if (descriptor !== "absent") {
      const baseline = await captureDirectorySnapshot(admittedRoot);
      const reference = await nativeWorkspaceSyncInternals.writeDescriptor({
        schema: "paperclip.native-workspace-sync/v1", state: "prepared",
        binding: { companyId: issue.companyId, runId: input.run.id, workspaceId: first.persistedExecutionWorkspace!.id,
          leaseId: "admitted-lease", providerLeaseId: "admitted-provider", localCwd: admittedRoot, remoteCwd },
        baseline: serializeDirectorySnapshot(baseline), baselineSha256: directorySnapshotSha256(baseline),
        gitSnapshot: null, seed: null, createdAt: new Date().toISOString(), finalizedAt: null, finalHostSha256: null, resourceDisposition: null,
      });
      input.run.runnerProfileJson = { ...input.run.runnerProfileJson, nativeWorkspaceSync: reference };
      await db.update(heartbeatRuns).set({ runnerProfileJson: input.run.runnerProfileJson }).where(eq(heartbeatRuns.id, input.run.id));
      if (descriptor === "corrupt") {
        await writeFile(nativeWorkspaceSyncInternals.descriptorPath(input.run.id, reference.descriptorSha256), "{}");
      }
    }
    const reserve = vi.spyOn(input.services.executionWorkspacesSvc, "assertTaskRepositoryRecoveryBinding");
    const prepare = vi.spyOn(input.services.executionWorkspacesSvc, "prepareTaskRepositoriesForAdmission");
    if (descriptor !== "corrupt") {
      const result = await prepareHeartbeatWorkspace(db, input);
      expect(result.executionTarget).toEqual(target);
      if (transport === "ssh" || transport === "task") expect(reserve).not.toHaveBeenCalled();
      else expect(reserve).toHaveBeenCalledWith({ companyId: issue.companyId, issueId: issue.id,
        workspaceId: first.persistedExecutionWorkspace!.id,
        // Without a committed sync descriptor the sandbox never received this
        // run's work, so recovery re-admits the host workspace it will seed from.
        cwd: transport === "daytona" && descriptor === "absent" ? first.executionWorkspace.cwd : admittedRoot,
        agentId: input.agent.id, runId: input.run.id });
      if (transport !== "daytona") {
        await expect(prepareNativeWorkspaceSync({ db, runId: input.run.id, companyId: issue.companyId,
          workspaceId: first.persistedExecutionWorkspace!.id, workspaceLocalDir: first.executionWorkspace.cwd,
          target, lease: result.activeEnvironmentLease!.lease })).resolves.toBeNull();
      }
      expect(admittedRoot).not.toBe(first.executionWorkspace.cwd);
    } else {
      await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("native_workspace_sync_descriptor_digest_mismatch");
      expect(reserve).not.toHaveBeenCalled();
      expect(await leases(input.run.id)).toMatchObject([{ status: "active" }]);
    }
    expect(prepare).not.toHaveBeenCalled();
    expect((await readIssue(issue.id)).executionWorkspaceId).toBeNull();
  });

  it("removes a newly created worktree when persistence fails and preserves the original error", async () => {
    const { input, source } = await fixture(true);
    const error = new Error("workspace persistence unavailable");
    let createdCwd = "";
    vi.spyOn(input.services.executionWorkspacesSvc, "create").mockImplementation(async args => { createdCwd = args.cwd!; throw error; });
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(error);
    expect(createdCwd).not.toBe("");
    await expect(access(createdCwd)).rejects.toThrow();
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("source content\n");
    expect(await leases(input.run.id)).toHaveLength(0);
  });

  it("preserves a reused worktree when its metadata update fails", async () => {
    const { input } = await fixture(true);
    const first = await prepareHeartbeatWorkspace(db, input);
    await reuse(input, first.persistedExecutionWorkspace!);
    await writeFile(join(first.executionWorkspace.cwd, "retained.txt"), "unsaved work");
    const error = new Error("workspace update unavailable");
    vi.spyOn(input.services.executionWorkspacesSvc, "update").mockRejectedValueOnce(error);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(error);
    expect(await readFile(join(first.executionWorkspace.cwd, "retained.txt"), "utf8")).toBe("unsaved work");
    expect(await leases(input.run.id)).toHaveLength(0);
  });

  it.each(["acquire", "realize", "ownership"] as const)("preserves %s errors and durable lease state for outer cleanup", async failure => {
    const { input, envOrchestrator } = await fixture();
    const error = new Error(`${failure} failed`);
    if (failure === "acquire") vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValueOnce(error);
    if (failure === "realize") vi.spyOn(envOrchestrator, "realizeForRun").mockRejectedValueOnce(error);
    if (failure === "ownership") vi.mocked(input.controllerLease.assertOwned).mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(error);
    expect(input.nativeRunnerPreparationSpans.at(-1)).toMatchObject({ name: failure === "realize" ? "environment.workspace.realize" : "environment.acquire", outcome: "failed" });
    expect((await readRun(input.run.id)).status).toBe("running");
    expect(await leases(input.run.id)).toHaveLength(failure === "acquire" ? 0 : 1);
    if (failure !== "acquire") {
      expect(await leases(input.run.id)).toMatchObject([{ status: "active" }]);
      // The production executor terminalizes first, then releases by durable run ID.
      await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, input.run.id));
      await envOrchestrator.releaseForRun({ heartbeatRunId: input.run.id, companyId: input.run.companyId, agentId: input.agent.id, status: "released" });
      expect(await leases(input.run.id)).toMatchObject([{ status: "released" }]);
    }
  });

  it("checks the acquired environment allowlist before realization", async () => {
    const { input, envOrchestrator } = await fixture();
    input.policy.executionPolicy = { managedSandboxOnly: true };
    const realize = vi.spyOn(envOrchestrator, "realizeForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("forbids local execution");
    expect(realize).not.toHaveBeenCalled();
    expect(await leases(input.run.id)).toMatchObject([{ status: "active" }]);
  });

  it("rejects low-trust local execution before resolving or provisioning a workspace", async () => {
    const { input } = await fixture(true);
    input.policy.trustPreset = {
      kind: "low_trust_review", preset: "low_trust_review", sourcePresets: {},
      boundary: { mode: "low_trust_review", companyId: input.agent.companyId, rootIssueId: input.task.issueId! },
    };
    const resolve = vi.spyOn(input.services, "resolveWorkspaceForRun");
    const create = vi.spyOn(input.services.executionWorkspacesSvc, "create");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("requires a sandbox environment");
    expect(resolve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(await leases(input.run.id)).toHaveLength(0);
  });

  // The heartbeat turns workspace selection off for every external provider,
  // so the instance isolated-workspace setting can never satisfy this run.
  // The refusal must name the real conflict instead of that setting.
  const lowTrustReview = (input: Awaited<ReturnType<typeof fixture>>["input"]) => ({
    kind: "low_trust_review" as const, preset: "low_trust_review" as const, sourcePresets: {},
    boundary: { mode: "low_trust_review" as const, companyId: input.agent.companyId, rootIssueId: input.task.issueId! },
  });
  function externalProviderRun(input: Awaited<ReturnType<typeof fixture>>["input"], provider: string) {
    input.agent.adapterType = "paperclip_runner";
    input.config.mergedConfig = { provider };
    input.reuse.isDotRun = true;
    return join(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner",
      provider === "muse" ? "muse-controllers" : "dot-controllers", input.agent.companyId, input.run.id);
  }

  it.each([
    ["grok_bot", false], ["grok_bot", true], ["openai_dot", false], ["claude_duet", false], ["muse", false],
  ] as const)("refuses low-trust %s runs as an external-provider conflict (isolated workspaces: %s)", async (provider, isolated) => {
    const { input } = await fixture(true);
    const controllerDir = externalProviderRun(input, provider);
    input.policy.isolatedWorkspacesEnabled = isolated;
    input.policy.trustPreset = lowTrustReview(input);
    // Without a cached environment, driver selection would call resolveEnvironment.
    input.environment.selectedEnvironmentForConfig = null;
    const resolveEnvironment = vi.spyOn(input.services.envOrchestrator, "resolveEnvironment");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("external provider"),
      details: { code: "low_trust_external_provider_unsupported" },
    });
    expect(resolveEnvironment).not.toHaveBeenCalled();
    await expect(access(controllerDir)).rejects.toThrow();
    expect(await leases(input.run.id)).toHaveLength(0);
  });

  // Controls for the absence checks above: each watched step runs when the
  // external-provider refusal does not apply.
  it("creates the controller directory for the same provider run under standard trust", async () => {
    const { input } = await fixture(true);
    const controllerDir = externalProviderRun(input, "grok_bot");
    await expect(access(controllerDir)).rejects.toThrow();
    const result = await prepareHeartbeatWorkspace(db, input);
    expect(result.executionWorkspace.cwd).toBe(controllerDir);
    await expect(access(controllerDir)).resolves.toBeUndefined();
  });

  it("resolves the environment for a low-trust local run without a cached environment", async () => {
    const { input } = await fixture(true);
    input.policy.trustPreset = lowTrustReview(input);
    input.environment.selectedEnvironmentForConfig = null;
    const resolveEnvironment = vi.spyOn(input.services.envOrchestrator, "resolveEnvironment");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow("requires a sandbox environment");
    expect(resolveEnvironment).toHaveBeenCalledOnce();
  });

  it("rejects remote recovery without its retained sync binding before acquiring a lease", async () => {
    const { input, envOrchestrator } = await fixture();
    input.reuse.runOptions.nativeRestartRecovery = {
      kind: "reattach_remote_runner", runId: input.run.id, leaseOwner: "controller",
      controllerGeneration: 1, providerAttempt: 1, restartKind: "hard", recoveryRequestId: null,
      remote: { providerLeaseId: "original-provider-lease", remoteCwd: "/original" },
    };
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toThrow(
      new Error("native_remote_recovery_lease_mismatch: stage=workspace_preparation field=workspace_reference"));
    expect(acquire).not.toHaveBeenCalled();
    expect(await leases(input.run.id)).toHaveLength(0);
    expect(input.nativeRunnerPreparationSpans).toMatchObject([{ name: "environment.acquire", outcome: "failed" }]);
  });

  // A same-run resume whose inherited runner identity was retired keeps the
  // run's own retained sandbox. When that sandbox is gone, it acquires as an
  // ordinary resume does.
  function retiredInheritedRunner(input: Awaited<ReturnType<typeof fixture>>["input"]) {
    const location = { leaseId: randomUUID(), providerLeaseId: "retained-sandbox", remoteCwd: "/retained" };
    input.run.runnerProfileJson = { ...(input.run.runnerProfileJson ?? {}),
      remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", workspaceId: randomUUID(), epoch: 2,
        state: "saved", snapshotId: randomUUID(), ...location },
      nativeInheritedRunnerRetirement: { schema: "paperclip.native-inherited-runner-retirement.v1",
        predecessorRunId: randomUUID(), retainedSandbox: location } };
    input.reuse.runOptions = { nativeLeaseOwner: "resume-owner" };
    return location;
  }

  it("resumes a retired inherited runner in its own retained sandbox", async () => {
    const { input, envOrchestrator } = await fixture();
    const location = retiredInheritedRunner(input);
    const reached = new Error("Reached the retained sandbox");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reattachRemoteLease: location }));
  });

  it("acquires as an ordinary resume when the retained sandbox is gone", async () => {
    const { input, envOrchestrator } = await fixture();
    retiredInheritedRunner(input);
    const reached = new Error("Reached ordinary acquisition");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun")
      .mockRejectedValueOnce(new Error("native_remote_recovery_lease_mismatch: stage=environment_acquire field=lease_status"))
      .mockRejectedValueOnce(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire.mock.calls[1]![0]).not.toHaveProperty("reattachRemoteLease");
  });

  it("keeps a live retained lease's scope failure instead of acquiring another sandbox", async () => {
    const { input, envOrchestrator } = await fixture();
    retiredInheritedRunner(input);
    const scope = new Error("native_remote_recovery_lease_mismatch: stage=environment_acquire field=lease_scope");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(scope);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(scope);
    expect(acquire).toHaveBeenCalledOnce();
  });

  it("resumes a retired inherited runner's native workspace sync sandbox", async () => {
    const { input, envOrchestrator } = await fixture();
    const location = { leaseId: randomUUID(), providerLeaseId: "retained-sync-sandbox", remoteCwd: "/retained-sync" };
    input.run.runnerProfileJson = { ...(input.run.runnerProfileJson ?? {}),
      nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", state: "prepared", workspaceId: randomUUID(),
        descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
        resourceDisposition: "destroy", ...location },
      nativeInheritedRunnerRetirement: { schema: "paperclip.native-inherited-runner-retirement.v1",
        predecessorRunId: randomUUID(), retainedSandbox: location } };
    input.reuse.runOptions = { nativeLeaseOwner: "resume-owner" };
    const reached = new Error("Reached the retained sync sandbox");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reattachRemoteLease: location }));
  });

  it("does not reuse a retained sandbox without a retired inherited runner", async () => {
    const { input, envOrchestrator } = await fixture();
    retiredInheritedRunner(input);
    delete (input.run.runnerProfileJson as Record<string, unknown>).nativeInheritedRunnerRetirement;
    const reached = new Error("Reached ordinary acquisition");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire.mock.calls[0]![0]).not.toHaveProperty("reattachRemoteLease");
  });

  // A server restart, or a sandbox transport that drops before the runner
  // starts, can interrupt a run after it prepared its remote task workspace on
  // one sandbox. Either same-run retry (a bootstrap restart, or a resume claim
  // for a bootstrap retry) must return to that sandbox: preparing on a new one
  // refuses because the run's own copy there is still unsaved.
  type SameRunReentry = "bootstrap_incomplete" | "resume_claim";
  async function ownUnsavedRemoteAllocation({ dirty = true, remoteCwd, snapshotId, reentry = "bootstrap_incomplete" }:
    { dirty?: boolean; remoteCwd?: string; snapshotId?: string; reentry?: SameRunReentry } = {}) {
    const { input, issue, envOrchestrator } = await fixture();
    configureRemotePersistence();
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentForConfig = { ...input.environment.localEnvironment,
      driver: "sandbox", config: { provider: "daytona" } };
    input.policy.requestedExecutionWorkspaceMode = "agent_default";
    input.policy.useIsolatedTaskDirectory = true;
    const reserved = new Error("Reached the first sandbox");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reserved);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reserved);
    const bound = await readIssue(issue.id);
    const [original] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, bound.executionWorkspaceId!));
    const location = { environmentId: input.environment.selectedEnvironmentId!, leaseId: randomUUID(),
      providerLeaseId: randomUUID(), remoteCwd: remoteCwd ?? original.cwd! };
    const authority = readRemoteWorkspaceAuthority(original.metadata)!;
    const [prepared] = await db.update(executionWorkspaces).set({ metadata: { ...original.metadata,
      remoteWorkspace: { ...authority, location, writerRunId: input.run.id, dirty,
        ...(snapshotId ? { snapshotId } : {}) } } })
      .where(eq(executionWorkspaces.id, original.id)).returning();
    await persistRecoveryInput(input, prepared.id, location.remoteCwd);
    input.reuse.existingExecutionWorkspace = toExecutionWorkspace(prepared);
    input.reuse.reusableExistingExecutionWorkspace = toExecutionWorkspace(prepared);
    input.reuse.nativeRecoveryExecutionWorkspaceId = prepared.id;
    input.reuse.requestedShouldReuseExisting = true;
    input.task.issueRef = bound;
    const leaseOwner = reentry === "bootstrap_incomplete" ? "restarted-controller" : "resume-owner";
    input.reuse.runOptions = reentry === "bootstrap_incomplete"
      ? { nativeRestartRecovery: { kind: "bootstrap_incomplete", runId: input.run.id, leaseOwner,
        controllerGeneration: 2, providerAttempt: 1, restartKind: "hard", recoveryRequestId: null } }
      : { nativeLeaseOwner: leaseOwner };
    const controller = await currentNativeControllerIdentity();
    await db.insert(nativeRunFinalizations).values({ runId: input.run.id, companyId: issue.companyId,
      issueId: issue.id, phase: "preparing", attempt: 1, controllerGeneration: 2,
      leaseOwner, leaseExpiresAt: new Date(Date.now() + 300_000),
      controllerBootId: controller.bootId, controllerPid: controller.pid,
      controllerProcessStartedAt: controller.processStartedAt });
    acquire.mockReset();
    const { environmentId: _environmentId, ...sandbox } = location;
    return { input, issue, acquire, sandbox, location, workspace: prepared };
  }

  describe.each<{ reentry: SameRunReentry; label: string }>([
    { reentry: "bootstrap_incomplete", label: "an incomplete bootstrap restart" },
    { reentry: "resume_claim", label: "a same-run bootstrap retry" },
  ])("$label", ({ reentry }) => {
  it("prepares in the sandbox holding the run's own unsaved workspace", async () => {
    const { input, acquire, sandbox } = await ownUnsavedRemoteAllocation({ reentry });
    const reached = new Error("Reached the run's own sandbox");
    acquire.mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reattachRemoteLease: sandbox }));
  });

  it("acquires another sandbox only when its own sandbox is gone", async () => {
    const { input, acquire } = await ownUnsavedRemoteAllocation({ reentry });
    const reached = new Error("Reached ordinary acquisition");
    acquire.mockRejectedValueOnce(new Error("native_remote_recovery_lease_mismatch: stage=environment_resume field=lease_expired"))
      .mockRejectedValueOnce(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire.mock.calls[1]![0]).not.toHaveProperty("reattachRemoteLease");
  });

  it("does not pin the retry to a sandbox whose workspace copy is saved", async () => {
    const { input, acquire } = await ownUnsavedRemoteAllocation({ dirty: false, reentry });
    const reached = new Error("Reached ordinary acquisition");
    acquire.mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire.mock.calls[0]![0]).not.toHaveProperty("reattachRemoteLease");
  });

  // The restarted bootstrap goes through real realization and remote
  // workspace preparation. Only the provider is simulated: a reattach request
  // returns the retained sandbox, and an ordinary request returns a new one.
  // The sandbox itself is a local directory driven through a command runner.
  type SandboxTransfer = { operationId: string;
    files: Array<{ kind: "file" | "directory"; sourcePath: string; targetPath: string }> };
  async function transfer(operations: SandboxTransfer[]) {
    const results = [];
    for (const operation of operations) {
      let bytes = 0;
      for (const file of operation.files) {
        await mkdir(dirname(file.targetPath), { recursive: true });
        await cp(file.sourcePath, file.targetPath, { recursive: file.kind === "directory" });
        if (file.kind === "file") bytes += (await stat(file.targetPath)).size;
      }
      results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred: bytes });
    }
    return { operations: results };
  }

  it("prepares the retry in its own sandbox and keeps the unsaved files there", async () => {
    const sandboxRoot = await mkdtemp(join(tmpdir(), "paperclip-own-unsaved-sandbox-"));
    try {
      const { input, issue, acquire, sandbox, location, workspace } = await ownUnsavedRemoteAllocation({
        remoteCwd: sandboxRoot, snapshotId: randomUUID(), reentry });
      await writeFile(join(sandboxRoot, "unsaved.txt"), "only the first sandbox has this work\n");
      const environment = input.environment.selectedEnvironmentForConfig!;
      const leaseRow = (values: { id: string; providerLeaseId: string; remoteCwd: string }) => ({
        ...values, companyId: issue.companyId, environmentId: environment.id, executionWorkspaceId: workspace.id,
        heartbeatRunId: input.run.id, issueId: issue.id, provider: "daytona", leasePolicy: "retain_on_failure" as const,
        metadata: { agentId: input.agent.id, remoteCwd: values.remoteCwd } });
      await db.insert(environmentLeases).values(leaseRow({ id: location.leaseId,
        providerLeaseId: location.providerLeaseId, remoteCwd: sandboxRoot }));
      acquire.mockImplementation(async args => {
        const reattach = args.reattachRemoteLease?.kind === "plugin_task" ? null : args.reattachRemoteLease;
        const leaseId = reattach?.leaseId ?? randomUUID();
        if (!reattach) await db.insert(environmentLeases).values(leaseRow({ id: leaseId,
          providerLeaseId: `new-sandbox-${leaseId}`, remoteCwd: join(tmpdir(), `new-sandbox-${leaseId}`) }));
        const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
        return { environment, lease: lease as never, leaseContext: buildEnvironmentLeaseContext(args),
          executionTransport: null,
          ...(reattach ? { sandboxLeaseAcquisition: { outcome: "resumed" as const, providerLeaseId: reattach.providerLeaseId } } : {}) };
      });
      const runner = {
        execute: async (command: { command: string; args?: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number }) => {
          const startedAt = new Date().toISOString();
          try {
            const result = await execFile(command.command, command.args ?? [], { cwd: command.cwd ?? sandboxRoot,
              env: { ...process.env, ...command.env }, timeout: command.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
            return { exitCode: 0, stdout: result.stdout, stderr: result.stderr, timedOut: false, signal: null, pid: process.pid, startedAt };
          } catch (error) {
            const failed = error as { code?: number; stdout?: string; stderr?: string };
            return { exitCode: typeof failed.code === "number" ? failed.code : 1, stdout: failed.stdout ?? "",
              stderr: failed.stderr ?? "", timedOut: false, signal: null, pid: process.pid, startedAt };
          }
        },
        syncIn: async (operations: SandboxTransfer[]) => transfer(operations),
        syncOut: async (operations: SandboxTransfer[]) => transfer(operations),
      };
      const resolveTarget = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget")
        .mockImplementation(async args => ({ kind: "remote", transport: "sandbox", remoteCwd: sandboxRoot, runner,
          provider: "daytona", leaseId: args.leaseId, sandboxId: args.lease?.providerLeaseId, timeoutMs: 300_000 }) as never);

      const result = await prepareHeartbeatWorkspace(db, input);

      expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reattachRemoteLease: sandbox }));
      expect(resolveTarget).toHaveBeenCalledOnce();
      expect(result.activeEnvironmentLease?.lease).toMatchObject({ id: location.leaseId,
        providerLeaseId: location.providerLeaseId, status: "active" });
      expect(result.executionTarget).toMatchObject({ kind: "remote", transport: "sandbox", remoteCwd: sandboxRoot,
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: location.providerLeaseId } });
      expect(await leases(input.run.id)).toMatchObject([{ id: location.leaseId, status: "active" }]);
      expect(await readFile(join(sandboxRoot, "unsaved.txt"), "utf8")).toBe("only the first sandbox has this work\n");
      const [stored] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(readRemoteWorkspaceAuthority(stored.metadata)).toMatchObject({ writerRunId: input.run.id, dirty: true, location });
    } finally {
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  });

  it("enables recoverPluginTask for same-run native resume with nativeLeaseOwner", async () => {
    const { input, envOrchestrator } = await fixture();
    input.reuse.runOptions = { nativeLeaseOwner: "resume-owner" };
    const reached = new Error("Reached same-run native resume acquisition");
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(reached);
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(reached);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recoverPluginTask: true }));
  });

  it("binds a replacement workspace from realization and snapshots the restore lease", async () => {
    const { input, envOrchestrator, issue } = await fixture();
    const realize = envOrchestrator.realizeForRun;
    vi.spyOn(envOrchestrator, "realizeForRun").mockImplementation(async args => {
      const result = await realize(args);
      const workspace = await input.services.executionWorkspacesSvc.create({ companyId: issue.companyId, projectId: issue.projectId!, projectWorkspaceId: issue.projectWorkspaceId, sourceIssueId: issue.id, name: "Realized workspace", mode: "shared_workspace", strategyType: "project_primary", cwd: args.executionWorkspace.cwd });
      return { ...result, persistedExecutionWorkspace: workspace, lease: { ...result.lease, metadata: { remoteCwd: "/original" } } };
    });
    const result = await prepareHeartbeatWorkspace(db, input);
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(result.persistedExecutionWorkspace!.id);
    expect(result.persistedExecutionWorkspace!.name).toBe("Realized workspace");
    result.activeEnvironmentLease!.lease.metadata!.remoteCwd = "/rebound";
    expect(result.workspaceRestoreSource!.metadata?.remoteCwd).toBe("/original");
  });

  it("aborts before acquiring an environment when Stop already aborted preparation", async () => {
    const { input, envOrchestrator } = await fixture();
    const controller = new AbortController();
    const stopped = new Error("Cancelled by a user");
    controller.abort(stopped);
    input.signal = controller.signal;
    const acquire = vi.spyOn(envOrchestrator, "acquireForRun");
    await expect(prepareHeartbeatWorkspace(db, input)).rejects.toBe(stopped);
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([
    { closedBy: "the terminal reaper", status: "archived", cleanupReason: "issue_terminal" },
    // A reaper cleanup that failed once, then removed the storage on a later sweep.
    { closedBy: "a retried terminal reaper cleanup", status: "cleanup_failed",
      cleanupReason: "issue_terminal | Workspace storage operation is incomplete; retry the same workspace" },
  ] as const)("detaches a plugin workspace removed by $closedBy during heartbeat environment selection and prepares a replacement with the selected agent and environment", async ({ status, cleanupReason }) => {
    const plugin = await createPluginWorkspaceFixture(db);
    const [pluginRow] = await db.select().from(plugins).where(eq(plugins.id, plugin.pluginId));
    await db.update(plugins).set({
      manifestJson: {
        ...pluginRow.manifestJson,
        capabilities: [...(pluginRow.manifestJson.capabilities ?? []), "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", displayName: "Task VM", configSchema: { type: "object" }, supportsTasks: true }],
        workspaceProvider: { ...pluginRow.manifestJson.workspaceProvider!, workspaceEnvironmentVersion: 1 },
      },
    }).where(eq(plugins.id, plugin.pluginId));
    const prepared = await preparePluginWorkspace(db, plugin.workers, plugin.input);
    expect(prepared).toBeTruthy();
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, plugin.runId));
    const [closed] = await db.update(executionWorkspaces).set({
      status,
      closedAt: new Date(),
      cleanupReason,
    }).where(eq(executionWorkspaces.id, prepared!.id)).returning();
    await removePluginWorkspace(db, plugin.workers, closed!, "a".repeat(40));
    const [removed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared!.id));
    expect(removed).toMatchObject({ status: "archived", metadata: { workspaceProviderRemoved: true } });

    const env = await environmentService(db).create({
      name: `Plugin task env ${plugin.issueId}`,
      driver: "plugin",
      status: "active",
      envVars: {},
      config: { pluginKey: pluginRow.pluginKey, driverKey: "tasks", driverConfig: { profile: "staging" } },
    });
    const [agentRow] = await db.update(agents).set({
      adapterType: "paperclip_runner",
      defaultEnvironmentId: env.id,
    }).where(eq(agents.id, plugin.input.agentId)).returning();
    const [nextRun] = await db.insert(heartbeatRuns).values({
      companyId: plugin.companyId,
      agentId: agentRow.id,
      issueId: plugin.issueId,
      status: "running",
    }).returning();
    const [taskRow] = await db.update(issues).set({
      executionWorkspacePreference: "reuse_existing",
      workspaceSelection: {
        version: 1,
        source: "explicit",
        selection: { kind: "existing", workspaceId: prepared!.id },
      },
      workspacePendingSelection: {
        version: 1,
        requestKey: "detach-test",
        expectedBindingRevision: 1,
        intent: {
          version: 1,
          source: "explicit",
          selection: { kind: "existing", workspaceId: prepared!.id },
        },
      },
    }).where(eq(issues.id, plugin.issueId)).returning();
    const [projectRow] = await db.select().from(projects).where(eq(projects.id, plugin.input.projectId));

    const recordedPrepareCalls: Array<{ agentId: string | null; runId: string | null; environment?: unknown }> = [];
    const agentRequiredWorkers: NonNullable<Parameters<typeof preparePluginWorkspace>[1]> = {
      getWorker: plugin.workers.getWorker,
      call: async (pluginId, method, params, timeoutMs) => {
        const req = params as { agentId?: string | null; runId?: string | null; environment?: unknown; operation?: { kind?: string } };
        if (req.operation?.kind === "prepare") {
          recordedPrepareCalls.push({ agentId: req.agentId ?? null, runId: req.runId ?? null, environment: req.environment });
          if (!req.agentId) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "Workspace preparation requires a selected agent",
              data: workspaceOperationErrorData(new PluginWorkspaceOperationError("unsupported_operation")),
            });
          }
        }
        return plugin.workers.call(pluginId, method, params, timeoutMs);
      },
    };
    const executionWorkspacesSvc = executionWorkspaceService(db, { pluginWorkerManager: agentRequiredWorkers });
    const environmentsSvc = environmentService(db);
    const settings = { mode: "isolated_workspace" as const };
    const selection = await selectHeartbeatEnvironment(db, {
      run: nextRun,
      agent: agentRow,
      task: {
        issueRef: taskRow,
        issueContext: taskRow,
        issueId: taskRow.id,
        context: { issueId: taskRow.id },
        executionProjectId: projectRow.id,
        workspaceProjectContext: { hasWorkspace: true },
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: true,
        taskWorkspaceIntent: taskRow.workspaceSelection,
        responsibleUserId: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: projectRow.executionWorkspacePolicy as any,
        issueExecutionWorkspaceSettings: settings,
        requestedExecutionWorkspaceMode: "isolated_workspace",
      },
      config: {
        config: {},
        sourceWorkspaceConfig: buildExecutionWorkspaceAdapterConfig({
          agentConfig: {},
          projectPolicy: projectRow.executionWorkspacePolicy as any,
          issueSettings: settings,
          mode: "isolated_workspace",
          legacyUseProjectWorkspace: null,
        }),
        issueAssigneeOverrides: null,
      },
      services: {
        environmentsSvc,
        executionWorkspacesSvc,
        instanceSettings: instanceSettingsService(db),
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    });
    expect(selection.existingExecutionWorkspace).toBeNull();
    expect(selection.reusableExistingExecutionWorkspace).toBeNull();
    expect(selection.requestedShouldReuseExisting).toBe(false);
    expect(taskRow.executionWorkspaceId).toBeNull();
    expect(taskRow.executionWorkspacePreference).toBeNull();
    const detachedIssueRow = await readIssue(plugin.issueId);
    expect(detachedIssueRow.executionWorkspaceId).toBeNull();
    expect(detachedIssueRow.executionWorkspacePreference).toBeNull();
    expect(detachedIssueRow.workspaceSelection).toBeNull();
    expect(detachedIssueRow.workspacePendingSelection).toBeNull();

    const envOrchestrator = environmentRunOrchestrator(db);
    const resolver = createHeartbeatWorkspaceResolver(db);
    const stopped = new Error("Reached plugin acquisition after replacement workspace prepared");
    vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);
    const prepInput: HeartbeatWorkspacePreparationInput = {
      run: nextRun,
      agent: agentRow,
      task: {
        issueRef: taskRow,
        issueId: taskRow.id,
        wasIssueAssignee: true,
        context: { issueId: taskRow.id, projectId: projectRow.id },
        responsibleUserId: null,
        previousSessionParams: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: projectRow.executionWorkspacePolicy as any,
        issueExecutionWorkspaceSettings: settings,
        environmentExecutionWorkspaceSettings: null,
        requestedExecutionWorkspaceMode: "isolated_workspace",
        effectiveExecutionWorkspaceMode: "isolated_workspace",
        useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
        nativeChatWorkspaceScope: null,
        executionPolicy: { executionMode: "any" },
      },
      reuse: {
        existingExecutionWorkspace: selection.existingExecutionWorkspace,
        reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
        requestedShouldReuseExisting: selection.requestedShouldReuseExisting,
        workspaceReuseRequest: selection.workspaceReuseRequest,
        nativeRecoveryExecutionWorkspaceId: selection.nativeRecoveryExecutionWorkspaceId,
        persistedNativeExecutionInput: selection.persistedNativeExecutionInput,
        isDotRun: selection.isDotRun,
        runOptions: {},
      },
      config: { mergedConfig: { workspaceStrategy: { type: "git_worktree" } }, configSnapshot: null, secretManifest: [] },
      environment: {
        localEnvironment: selection.localEnvironment,
        selectedEnvironmentId: selection.selectedEnvironmentId,
        selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig,
        environmentResolution: selection.environmentResolution,
        resolvedInstanceSettings: selection.resolvedInstanceSettings,
      },
      services: {
        executionWorkspacesSvc,
        workspaceOperationsSvc: workspaceOperationService(db),
        envOrchestrator,
        workspaceWorkers: agentRequiredWorkers,
        ...resolver,
        appendRunEvent: vi.fn(),
      },
      controllerLease: { assertOwned: async () => undefined },
      nativeRunnerPreparationSpans: [],
    };
    await expect(prepareHeartbeatWorkspace(db, prepInput)).rejects.toBe(stopped);

    const updatedIssue = await readIssue(plugin.issueId);
    expect(updatedIssue.executionWorkspaceId).toBeTruthy();
    expect(updatedIssue.executionWorkspaceId).not.toBe(prepared!.id);
    const [archivedOld] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared!.id));
    expect(archivedOld.status).toBe("archived");
    expect(archivedOld.metadata).toMatchObject({ workspaceProviderRemoved: true, workspaceProviderRestoration: null });
    expect(recordedPrepareCalls.at(-1)).toMatchObject({
      agentId: agentRow.id,
      runId: nextRun.id,
      environment: { id: env.id, driverKey: "tasks", config: { profile: "staging" } },
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each(["review", "reassignment"] as const)(
    "prepares a separate plugin task directory on a repository-free project with storageProviderPluginId during %s",
    async (kind) => {
      const { input, issue, envOrchestrator } = await fixture();
      const companyId = input.agent.companyId;
      const storage = await createPluginWorkspaceFixture(db, companyId);
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, storage.pluginId));
      await db.update(plugins).set({
        manifestJson: {
          ...plugin.manifestJson,
          capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
          environmentDrivers: [
            {
              driverKey: "tasks",
              supportsTasks: true,
              displayName: "Agent Computer",
              configSchema: { type: "object", properties: {} },
            },
          ],
        },
      }).where(eq(plugins.id, storage.pluginId));
      const [repoFreeProject] = await db.insert(projects).values({
        companyId,
        name: `Repo-free plugin project ${randomUUID().slice(0, 6)}`,
        executionWorkspacePolicy: {
          enabled: true,
          storageProviderPluginId: storage.pluginId,
        },
      }).returning();
      const pluginEnvironment = await environmentService(db).create(companyId, {
        name: `Plugin computer ${issue.id}`,
        driver: "plugin",
        status: "active",
        envVars: {},
        config: { pluginKey: plugin.pluginKey, driverKey: "tasks", driverConfig: {} },
      });
      await db.update(agents).set({
        adapterType: "paperclip_runner",
        defaultEnvironmentId: pluginEnvironment.id,
      }).where(eq(agents.id, input.agent.id));
      const [agentB] = await db.insert(agents).values({
        companyId,
        name: "Agent B",
        adapterType: "paperclip_runner",
        status: "active",
        defaultEnvironmentId: pluginEnvironment.id,
      }).returning();
      await db.update(issues).set({
        projectId: repoFreeProject.id,
        projectWorkspaceId: null,
        executionWorkspaceId: null,
        executionWorkspacePreference: null,
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        assigneeAgentId: input.agent.id,
      }).where(eq(issues.id, issue.id));

      const workerAgent = (await db.select().from(agents).where(eq(agents.id, input.agent.id)))[0]!;
      const executionWorkspacesSvc = executionWorkspaceService(db, { pluginWorkerManager: storage.workers });
      const environmentsSvc = environmentService(db);
      const instanceSettingsSvc = instanceSettingsService(db);
      const resolver = createHeartbeatWorkspaceResolver(db);
      const stopped = new Error("Plugin acquisition boundary");
      vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stopped);

      const prepareTurn = async (params: {
        agentRow: typeof workerAgent;
        runRow: typeof input.run;
        context: Record<string, unknown>;
        wasIssueAssignee: boolean;
      }) => {
        const currentIssue = await readIssue(issue.id);
        const projectPolicy = repoFreeProject.executionWorkspacePolicy as any;
        const issueSettings = currentIssue.executionWorkspaceSettings as any;
        const mode = resolveExecutionWorkspaceMode({
          projectPolicy,
          issueSettings,
          legacyUseProjectWorkspace: null,
        });
        const sourceWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
          agentConfig: (params.agentRow.adapterConfig ?? {}) as Record<string, unknown>,
          projectPolicy,
          issueSettings,
          mode,
          legacyUseProjectWorkspace: null,
        });
        const selection = await selectHeartbeatEnvironment(db, {
          run: params.runRow,
          agent: params.agentRow,
          task: {
            issueRef: currentIssue,
            issueContext: currentIssue,
            issueId: currentIssue.id,
            context: params.context,
            executionProjectId: repoFreeProject.id,
            workspaceProjectContext: { hasWorkspace: false },
            boundSourceWorkspace: null,
            hasSelectedWorkspaceSource: false,
            taskWorkspaceIntent: currentIssue.workspaceSelection,
            responsibleUserId: null,
          },
          policy: {
            trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
            isolatedWorkspacesEnabled: true,
            projectExecutionWorkspacePolicy: projectPolicy,
            issueExecutionWorkspaceSettings: issueSettings,
            requestedExecutionWorkspaceMode: mode,
          },
          config: {
            config: (params.agentRow.adapterConfig ?? {}) as Record<string, unknown>,
            sourceWorkspaceConfig,
            issueAssigneeOverrides: null,
          },
          services: {
            environmentsSvc,
            executionWorkspacesSvc,
            instanceSettings: instanceSettingsSvc,
            findSharedWorkspaceHolder: async () => null,
            findExecutionWorkspaceHolder: async () => null,
          },
        });
        const { mergedConfig, configSnapshot } = buildHeartbeatWorkspaceConfiguration(
          sourceWorkspaceConfig,
          {
            trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
            useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
            explicitTaskDirectory: selection.explicitTaskDirectory,
            requestedExecutionWorkspaceMode: mode,
          },
          selection.selectedEnvironmentId,
        );
        await expect(prepareHeartbeatWorkspace(db, {
          run: params.runRow,
          agent: params.agentRow,
          task: {
            issueRef: currentIssue,
            issueId: currentIssue.id,
            wasIssueAssignee: params.wasIssueAssignee,
            context: params.context,
            responsibleUserId: null,
            previousSessionParams: null,
          },
          policy: {
            trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
            isolatedWorkspacesEnabled: true,
            effectiveExecutionWorkspaceMode: selection.effectiveExecutionWorkspaceMode,
            requestedExecutionWorkspaceMode: mode,
            useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
            nativeChatWorkspaceScope: selection.nativeChatWorkspaceScope,
            projectExecutionWorkspacePolicy: projectPolicy,
            issueExecutionWorkspaceSettings: issueSettings,
            environmentExecutionWorkspaceSettings: null,
            executionPolicy: selection.executionPolicy,
          },
          reuse: {
            existingExecutionWorkspace: selection.existingExecutionWorkspace,
            reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
            requestedShouldReuseExisting: selection.requestedShouldReuseExisting,
            workspaceReuseRequest: selection.workspaceReuseRequest,
            nativeRecoveryExecutionWorkspaceId: selection.nativeRecoveryExecutionWorkspaceId,
            persistedNativeExecutionInput: selection.persistedNativeExecutionInput,
            isDotRun: selection.isDotRun,
            runOptions: {},
          },
          config: { mergedConfig, configSnapshot, secretManifest: [] },
          environment: {
            localEnvironment: selection.localEnvironment,
            selectedEnvironmentId: selection.selectedEnvironmentId,
            selectedEnvironmentForConfig: selection.selectedEnvironmentForConfig,
            environmentResolution: selection.environmentResolution,
            resolvedInstanceSettings: selection.resolvedInstanceSettings,
            detachedCrossStorageReview: selection.detachedCrossStorageReview,
          },
          services: {
            executionWorkspacesSvc,
            workspaceOperationsSvc: workspaceOperationService(db),
            envOrchestrator,
            workspaceWorkers: storage.workers,
            ...resolver,
            appendRunEvent: vi.fn(),
          },
          controllerLease: { assertOwned: async () => undefined },
          nativeRunnerPreparationSpans: [],
        })).rejects.toBe(stopped);
        return selection;
      };

      // Turn 1: worker agent creates and binds its adapter_managed plugin task workspace.
      await prepareTurn({
        agentRow: workerAgent,
        runRow: input.run,
        context: { issueId: issue.id, projectId: repoFreeProject.id },
        wasIssueAssignee: true,
      });
      const workerWorkspaceId = (await readIssue(issue.id)).executionWorkspaceId!;
      expect(workerWorkspaceId).toBeTruthy();

      // Turn 2: peer agent wakes for native_completion_review or reassignment in the same plugin environment.
      if (kind === "reassignment") {
        await db.update(issues).set({ assigneeAgentId: agentB.id }).where(eq(issues.id, issue.id));
      }
      const [runB] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: agentB.id,
        issueId: issue.id,
        scopeKind: "issue",
        invocationSource: kind === "review" ? "on_demand" : "assignment",
        status: "running",
        runtimeMode: "native",
      }).returning();
      const reviewContext = kind === "review"
        ? {
            issueId: issue.id,
            projectId: repoFreeProject.id,
            nativeReviewAssignment: {
              kind: "native_completion_review",
              reviewerAgentId: agentB.id,
              sourceRunId: input.run.id,
              requestedAt: "2026-01-01T00:00:00.000Z",
            },
          }
        : { issueId: issue.id, projectId: repoFreeProject.id };

      const secondSelection = await prepareTurn({
        agentRow: agentB,
        runRow: runB,
        context: reviewContext,
        wasIssueAssignee: kind === "reassignment",
      });
      expect(secondSelection.detachedCrossStorageReview).toBe(false);
      expect(secondSelection.useIsolatedTaskDirectory).toBe(true);

      const allWorkspaces = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.companyId, companyId));
      const agentBWorkspace = allWorkspaces.find((ws) => ws.id !== workerWorkspaceId);
      expect(agentBWorkspace).toMatchObject({
        providerType: "adapter_managed",
        strategyType: "project_primary",
        mode: "isolated_workspace",
        projectId: repoFreeProject.id,
        projectWorkspaceId: null,
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId: agentB.id,
            environmentId: pluginEnvironment.id,
            pluginKey: plugin.pluginKey,
            driverKey: "tasks",
          },
        },
      });
      const finalIssue = await readIssue(issue.id);
      if (kind === "review") {
        expect(finalIssue.executionWorkspaceId).toBe(workerWorkspaceId);
      } else {
        expect(finalIssue.executionWorkspaceId).toBe(agentBWorkspace!.id);
      }
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );
});
