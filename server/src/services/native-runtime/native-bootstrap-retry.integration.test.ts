import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import {
  completionContracts,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  plugins,
} from "@paperclipai/db";
import {
  captureLegacyDurablePrpCheckpoint,
  DurablePrpControlPlane,
  parseNativeExecutionInput,
  type NativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
import {
  describeEmbeddedPostgres,
  nativeRestartFixture,
} from "../../__tests__/helpers/native-restart.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { materializeAsset } from "./runtime-context.js";
import { canonicalNativeRuntimeContextDigest } from "../../vendor/paperclip-runner/index.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { admitUnclaimedNativeBootstrapRetry } from "./native-bootstrap-retry.js";
import { nativeHarnessBackupExpirationService } from "./native-harness-backup-expiration.js";
import { insertMigratedNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import {
  createRunnerdBackend,
  migrateRunnerdStateRootForExecution,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";
import { createUnconfirmedPluginCheckpointError } from "../environment-task-runtime.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";

const ARTIFACT = {
  version: "fixture-runner",
  digest: `sha256:${"a".repeat(64)}`,
};

describeEmbeddedPostgres("plugin task bootstrap retry and checkpoint authority", () => {
  const environment = nativeRestartFixture();
  const previousStateBase = process.env.PAPERCLIP_RUNNERD_STATE_DIR;

  afterEach(() => {
    if (previousStateBase === undefined) {
      delete process.env.PAPERCLIP_RUNNERD_STATE_DIR;
    } else {
      process.env.PAPERCLIP_RUNNERD_STATE_DIR = previousStateBase;
    }
  });

  async function seedPluginBootstrapScenario(
    label: string,
    options: {
      issueTicket?: boolean;
      completeSessionOpen?: boolean;
      seedProviderEvent?: boolean;
      priorLeaseTerminated?: boolean;
    } = {},
  ) {
    const fixture = await environment.seedRun(`PLUGIN-BOOTSTRAP-${label}`);
    const { db, runId, issueId, native } = fixture;
    const { companyId, agentId, runtimeRoot } = environment.current;
    const stateBase = join(runtimeRoot, `runnerd-state-${label}-${randomUUID()}`);
    const workspaceDir = join(runtimeRoot, `workspace-${label}-${randomUUID()}`);
    const credentialHome = join(runtimeRoot, `creds-${label}-${randomUUID()}`);
    await mkdir(stateBase, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(credentialHome, { recursive: true });
    await writeFile(
      join(credentialHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "synthetic-fixture" }),
      { mode: 0o600 },
    );
    process.env.PAPERCLIP_RUNNERD_STATE_DIR = stateBase;

    const executionWorkspaceId = randomUUID();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const lease1Id = randomUUID();
    const lease2Id = randomUUID();
    const leaseOwner = `controller-${randomUUID()}`;
    const providerKey = `plugin:${pluginId}:tasks`;

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      sourceIssueId: issueId,
      mode: "isolated",
      strategyType: "directory",
      name: `Plugin workspace ${label}`,
      cwd: workspaceDir,
    });
    await db.update(issues).set({
      executionWorkspaceId,
      executionRunId: runId,
      checkoutRunId: runId,
      status: "in_progress",
    }).where(eq(issues.id, issueId));
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: pluginId,
      packageName: `fixture-plugin-${label}`,
      version: "1",
      status: "ready",
      manifestJson: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
      } as never,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Fixture env ${label}`,
      driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} },
    });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [contract] = await db
      .select()
      .from(completionContracts)
      .where(eq(completionContracts.issueId, issueId));

    const runtimeContext = nativeRuntimeContextFixture();
    runtimeContext.instructions.bundle = await materializeAsset([
      { path: "AGENTS.md", mode: 0o444, content: Buffer.from("Complete the plugin bootstrap fixture task.\n") },
    ]);
    runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(runtimeContext);

    const execution: NativeExecutionInput = parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v5",
      executionMode: "default",
      planningContext: null,
      runtimeContext,
      binding: { companyId, agentId, issueId, runId, executionWorkspaceId },
      provider: { kind: "codex", model: "fixture-model", approvalPolicy: "never" },
      task: {
        identifier: `TST-${label}`,
        title: issue!.title,
        description: null,
        prompt: "Complete the plugin bootstrap fixture task.",
        workMode: "standard",
      },
      workspace: { cwd: workspaceDir, repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId: native.normalizedSessionId,
        driverKind: "codex_app_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      },
      completionContract: {
        id: contract!.id,
        sha256: contract!.canonicalSha256,
        schemaVersion: "paperclip.completion-contract.v1",
        contract: buildNativeCompletionContract(issue!, { revision: contract!.revision }),
      },
      interactionResponses: [],
      credentialBindings: [],
    });

    await db.update(heartbeatRuns).set({
      status: "running",
      finishedAt: null,
      runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) || ${JSON.stringify({
        nativeExecutionInput: execution,
      })}::jsonb`,
    }).where(eq(heartbeatRuns.id, runId));

    await db.update(nativeRunFinalizations).set({
      phase: "observed",
      attempt: 1,
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      failureCode: null,
      failureDetail: null,
      nextAttemptAt: null,
    }).where(eq(nativeRunFinalizations.runId, runId));

    if (options.seedProviderEvent) {
      await db.insert(heartbeatRunEvents).values({
        companyId,
        runId,
        agentId,
        seq: 1,
        eventType: "session.started",
        stream: "system",
        level: "info",
        message: "Provider session opened on prior attempt",
        payload: { providerSessionId: "provider-session-1" },
      });
    }

    const priorIdentity = {
      runnerInstanceId: native.runnerInstanceId,
      environmentLeaseId: lease1Id,
      runId,
      normalizedSessionId: native.normalizedSessionId,
      turnId: `turn-${runId}`,
      itemId: `item-${runId}`,
    };

    await db.insert(environmentLeases).values([
      {
        id: lease1Id,
        companyId,
        environmentId,
        executionWorkspaceId,
        issueId,
        heartbeatRunId: runId,
        provider: providerKey,
        providerLeaseId: "task-l1",
        status: options.priorLeaseTerminated === false ? "active" : "released",
        releasedAt: options.priorLeaseTerminated === false ? null : new Date(),
        cleanupStatus: options.priorLeaseTerminated === false ? null : "success",
        leasePolicy: "per_run",
        metadata: {
          driver: "plugin",
          pluginId,
          pluginKey: pluginId,
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskIdentity: {
            runnerId: priorIdentity.runnerInstanceId,
            leaseId: priorIdentity.environmentLeaseId,
            runId: priorIdentity.runId,
            sessionId: priorIdentity.normalizedSessionId,
            turnId: priorIdentity.turnId,
            itemId: priorIdentity.itemId,
          },
          ...(options.priorLeaseTerminated === false
            ? {}
            : {
                remoteExecutionTermination: remoteTerminationReceipt(
                  {
                    id: lease1Id,
                    companyId,
                    heartbeatRunId: runId,
                    provider: providerKey,
                    providerLeaseId: "task-l1",
                  },
                  { providerLeaseId: "task-l1", state: "stopped" },
                ),
              }),
        },
      },
      {
        id: lease2Id,
        companyId,
        environmentId,
        executionWorkspaceId,
        issueId,
        heartbeatRunId: runId,
        provider: providerKey,
        providerLeaseId: "task-l2",
        status: "active",
        expiresAt: new Date(Date.now() + 20 * 60_000),
        leasePolicy: "per_run",
        metadata: {
          driver: "plugin",
          pluginId,
          pluginKey: pluginId,
          driverKey: "tasks",
          runnerTaskLease: true,
        },
      },
    ]);

    const scoped = scopedRunnerdStateRoot(execution);
    const controlPlaneDir = join(scoped, "control-plane");
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: controlPlaneDir,
      identity: priorIdentity,
      expectedRunnerVersion: ARTIFACT.version,
      expectedRunnerDigest: ARTIFACT.digest,
    });
    let flushedCheckpoint: Awaited<ReturnType<typeof captureLegacyDurablePrpCheckpoint>> | undefined;
    controlPlane.setCheckpointPersistence(async snapshot => {
      flushedCheckpoint = snapshot;
    });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    controlPlane.persistRunAttachTemplate(template);
    controlPlane.queueCommand("run.prepare", template);
    controlPlane.queueCommand("session.open", { reuse: "same_session" });
    if (options.issueTicket) {
      controlPlane.issueBootstrapTicket(60_000);
    }
    await controlPlane.flushCheckpoint();
    let checkpoint = flushedCheckpoint!;
    checkpoint.restoreSessionDirectory(scoped);

    const statePath = join(controlPlaneDir, "control-plane-state.json");
    let stateContents = await readFile(statePath, "utf8");
    if (options.completeSessionOpen) {
      const parsed = JSON.parse(stateContents) as Record<string, unknown>;
      const commands = parsed.commands as Array<Record<string, unknown>>;
      commands[0]!.status = "completed";
      commands[1]!.status = "completed";
      parsed.connectionCount = 1;
      stateContents = JSON.stringify(parsed);
      await writeFile(statePath, stateContents, "utf8");
      checkpoint = captureLegacyDurablePrpCheckpoint(stateContents, priorIdentity, ARTIFACT);
    }

    await db.transaction(async tx => {
      await insertMigratedNativeRunnerCheckpoint(tx, execution.binding, checkpoint);
    });

    return {
      db,
      execution,
      priorIdentity,
      lease1Id,
      lease2Id,
      leaseOwner,
      scoped,
      stateBase,
      stateContents,
      credentialHome,
    };
  }

  it("admits an unclaimed bootstrap retry on a fresh plugin task lease without calling read_state on the dead lease", async () => {
    const scenario = await seedPluginBootstrapScenario("unclaimed-cross-lease");
    const { db, execution, priorIdentity, lease1Id, lease2Id, leaseOwner, scoped, stateContents, credentialHome } =
      scenario;

    await expect(
      admitUnclaimedNativeBootstrapRetry({
        db,
        execution,
        leaseOwner,
        localStateContents: stateContents,
        environmentLeaseId: lease1Id,
      } as Parameters<typeof admitUnclaimedNativeBootstrapRetry>[0]),
    ).resolves.toBe(true);

    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return {
        kind: "description",
        taskId: "task-l2",
        launchPreparationVersion: 1,
        projectAuthCheckVersion: 1,
        runner: ARTIFACT,
      };
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: lease2Id,
      runnerTask: task,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "task-l2" },
    };

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        runnerExecutionTarget: target as never,
        bootstrapRetryLeaseOwner: leaseOwner,
      }),
    ).resolves.toMatchObject({ binding: undefined, pluginCheckpointRetired: false });

    expect(task).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "read_state" }));
    expect(existsSync(scoped)).toBe(false);

    // Next step in executePaperclipNativeSession: createRunnerdBackend must succeed
    // on fresh lease L2 without calling resolvePluginTaskResume for dead L1.
    const backend = await createRunnerdBackend({
      db,
      execution,
      runnerInstanceId: priorIdentity.runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiCredentialHome: credentialHome,
      managedAiCredentialIdentity: "revision",
      managedAiAccountIdentity: "account",
      runnerEnvironment: { OPENAI_API_KEY: "synthetic-fixture" },
      runnerExecutionTarget: target as never,
    });
    expect(backend).toBeDefined();
    expect(task).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "read_state" }));
  });

  it("recovers a pre-session plugin bootstrap crash on a fresh lease when L1 is confirmed stopped with no session state", async () => {
    const scenario = await seedPluginBootstrapScenario("incomplete-stopped-cross-lease", {
      issueTicket: true,
    });
    const { db, execution, priorIdentity, lease2Id, leaseOwner, scoped, credentialHome } = scenario;

    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return {
        kind: "description",
        taskId: "task-l2",
        launchPreparationVersion: 1,
        projectAuthCheckVersion: 1,
        runner: ARTIFACT,
      };
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: lease2Id,
      runnerTask: task,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "task-l2" },
    };

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        runnerExecutionTarget: target as never,
        bootstrapRetryLeaseOwner: leaseOwner,
      }),
    ).resolves.toMatchObject({ binding: undefined, pluginCheckpointRetired: false });

    expect(task).toHaveBeenCalledWith(expect.objectContaining({ kind: "read_state", resumeFrom: "task-l1" }));
    expect(existsSync(scoped)).toBe(false);

    const backend = await createRunnerdBackend({
      db,
      execution,
      runnerInstanceId: priorIdentity.runnerInstanceId,
      runnerIngressAuthorized: true,
      managedAiCredentialHome: credentialHome,
      managedAiCredentialIdentity: "revision",
      managedAiAccountIdentity: "account",
      runnerEnvironment: { OPENAI_API_KEY: "synthetic-fixture" },
      runnerExecutionTarget: target as never,
    });
    expect(backend).toBeDefined();
  });

  it("fails closed on checkpoint_status_unconfirmed during resume_dead_runner even if bootstrap is incomplete", async () => {
    const scenario = await seedPluginBootstrapScenario("resume-dead-runner-fail-closed");
    const { db, execution, lease2Id, leaseOwner } = scenario;

    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return { kind: "description", taskId: "task-l2", launchPreparationVersion: 1, projectAuthCheckVersion: 1, runner: ARTIFACT };
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: leaseOwner,
        restartRecovery: {
          kind: "resume_dead_runner",
          runId: execution.binding.runId,
          leaseOwner,
          controllerGeneration: 2,
          providerAttempt: 2,
          restartKind: "hard",
          recoveryRequestId: null,
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: lease2Id,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
        } as never,
      }),
    ).rejects.toThrow("checkpoint_status_unconfirmed");
  });

  it("fails closed on checkpoint_status_unconfirmed when provider events exist on the run", async () => {
    const scenario = await seedPluginBootstrapScenario("provider-events-fail-closed", {
      issueTicket: true,
      seedProviderEvent: true,
    });
    const { db, execution, lease2Id, leaseOwner } = scenario;

    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return { kind: "description", taskId: "task-l2", launchPreparationVersion: 1, projectAuthCheckVersion: 1, runner: ARTIFACT };
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: leaseOwner,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: lease2Id,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
        } as never,
      }),
    ).rejects.toThrow("checkpoint_status_unconfirmed");
  });

  it("fails closed on checkpoint_status_unconfirmed when session.open already completed in the journal", async () => {
    const scenario = await seedPluginBootstrapScenario("session-opened-fail-closed", {
      issueTicket: true,
      completeSessionOpen: true,
    });
    const { db, execution, lease2Id, leaseOwner } = scenario;

    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return { kind: "description", taskId: "task-l2", launchPreparationVersion: 1, projectAuthCheckVersion: 1, runner: ARTIFACT };
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db,
        execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: leaseOwner,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: lease2Id,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
        } as never,
      }),
    ).rejects.toThrow("checkpoint_status_unconfirmed");
  });

  it("fails closed when the prior lease stop is unconfirmed or sessionStateAvailable is omitted", async () => {
    const unstopped = await seedPluginBootstrapScenario("prior-not-stopped", {
      issueTicket: true,
      priorLeaseTerminated: false,
    });
    const task = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({
          executionStopped: true,
          sessionStateAvailable: false,
        });
      }
      return { kind: "description", taskId: "task-l2", launchPreparationVersion: 1, projectAuthCheckVersion: 1, runner: ARTIFACT };
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db: unstopped.db,
        execution: unstopped.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: unstopped.leaseOwner,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: unstopped.lease2Id,
          runnerTask: task,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
        } as never,
      }),
    ).rejects.toThrow("predecessor_not_stopped");

    const unknownState = await seedPluginBootstrapScenario("unknown-session-state", {
      issueTicket: true,
    });
    const unknownTask = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "read_state") {
        throw createUnconfirmedPluginCheckpointError({ executionStopped: true });
      }
      return { kind: "description", taskId: "task-l2", launchPreparationVersion: 1, projectAuthCheckVersion: 1, runner: ARTIFACT };
    });

    await expect(
      migrateRunnerdStateRootForExecution({
        db: unknownState.db,
        execution: unknownState.execution,
        allowVerifiedBackup: true,
        allowLocalRecovery: false,
        bootstrapRetryLeaseOwner: unknownState.leaseOwner,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: ".",
          leaseId: unknownState.lease2Id,
          runnerTask: unknownTask,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
        } as never,
      }),
    ).rejects.toThrow("checkpoint_status_unconfirmed");
  });

  it("expires bootstrap_retry_retired quarantine directories after retention elapses", async () => {
    const scenario = await seedPluginBootstrapScenario("quarantine-expiration");
    const { db, execution, lease2Id, leaseOwner, scoped } = scenario;
    const runnerStateBase = dirname(scoped);

    const task = vi.fn(async () => ({
      kind: "description",
      taskId: "task-l2",
      launchPreparationVersion: 1,
      projectAuthCheckVersion: 1,
      runner: ARTIFACT,
    }));

    await migrateRunnerdStateRootForExecution({
      db,
      execution,
      allowVerifiedBackup: true,
      allowLocalRecovery: false,
      bootstrapRetryLeaseOwner: leaseOwner,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: ".",
        leaseId: lease2Id,
        runnerTask: task,
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-l2" },
      } as never,
    });

    const quarantineDir = join(runnerStateBase, "quarantine");
    const retiredPrefix = `${basename(scoped)}.bootstrap_retry_retired.`;
    const before = (await readdir(quarantineDir)).filter(name => name.startsWith(retiredPrefix));
    expect(before).toHaveLength(1);

    await db.update(heartbeatRuns).set({
      status: "succeeded",
      finishedAt: new Date(),
    }).where(eq(heartbeatRuns.id, execution.binding.runId));
    await db.update(nativeRunFinalizations).set({
      phase: "committed",
      leaseOwner: null,
      leaseExpiresAt: null,
    }).where(eq(nativeRunFinalizations.runId, execution.binding.runId));
    await db.update(environmentLeases).set({
      status: "released",
      releasedAt: new Date(),
    }).where(eq(environmentLeases.id, lease2Id));
    await db.update(issues).set({
      status: "done",
      executionRunId: null,
      checkoutRunId: null,
    }).where(eq(issues.id, execution.binding.issueId));

    const expiration = nativeHarnessBackupExpirationService(db, {
      duty: "evidence",
      stateBase: runnerStateBase,
      evidenceRetentionDays: 7,
      isSessionBusy: () => false,
    });
    const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await expiration.tick({ now: future });

    const after = (await readdir(quarantineDir)).filter(name => name.startsWith(retiredPrefix));
    expect(after).toEqual([]);
  });
});
