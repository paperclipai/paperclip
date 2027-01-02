import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import * as pluginRegistry from "../plugin-registry.js";
import * as pluginTaskResume from "../plugin-task-resume.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeHarnessBackupExpirationService } from "./native-harness-backup-expiration.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import {
  migrateRunnerdStateRootForExecution,
  providerSessionReplaceableAfterStateLoss,
  recoverPluginRunnerCheckpoint,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

function makeExecution(runId: string, mode: "warm" | "per_turn" = "warm") {
  return buildNativeExecutionInput({
    companyId: "10000000-0000-4000-8000-000000000001",
    runId,
    issue: {
      id: "20000000-0000-4000-8000-000000000002",
      identifier: "TEST-1",
      title: "Paperclip Computer warm recovery",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue conversation",
    agentId: "30000000-0000-4000-8000-000000000003",
    workspace: { id: "40000000-0000-4000-8000-000000000004", cwd: "/tmp/ws", repoUrl: null, repoRef: null, branchName: null },
    normalizedSessionId: "50000000-0000-4000-8000-000000000005",
    provider: "acpx",
    acpxAgent: "antigravity",
    model: "gemini-4-neon-medium",
    lifecyclePolicy: mode === "warm" ? { mode, idleTimeoutMs: 300_000 } : { mode, idleTimeoutMs: null },
    completionContract: {
      id: "70000000-0000-4000-8000-000000000007",
      sha256: `sha256:${"a".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "v1",
        objective: "Answer user",
        criteria: [{ id: "done", requirement: "Done" }],
      },
    },
    runtimeContext: nativeRuntimeContextFixture(),
  });
}

async function makeFakeDb(priorExecution: ReturnType<typeof makeExecution>, options?: { activePriorLease?: boolean }): Promise<Db> {
  const controller = await currentNativeControllerIdentity();
  const committedPrior = {
    run: {
      id: priorExecution.binding.runId,
      companyId: priorExecution.binding.companyId,
      agentId: priorExecution.binding.agentId,
      nativeIssueId: priorExecution.binding.issueId,
      runtimeMode: "native",
      status: "succeeded",
      resultJson: null,
      runnerProfileJson: { nativeExecutionInput: priorExecution },
      processPid: null,
      processGroupId: null,
      processStartedAt: null,
    },
    owner: {
      runId: priorExecution.binding.runId,
      companyId: priorExecution.binding.companyId,
      issueId: priorExecution.binding.issueId,
      phase: "committed",
      resultId: "result-1",
      failureCode: null,
      leaseOwner: null,
      recoveryState: null,
      controllerPid: controller.pid,
      controllerProcessStartedAt: controller.processStartedAt,
      controllerBootId: controller.bootId,
    },
  };
  return {
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => (fields && "run" in fields && "owner" in fields ? [committedPrior] : []),
          }),
        }),
        leftJoin: () => ({
          where: () => ({
            limit: async () => (fields && "run" in fields && "owner" in fields ? [committedPrior] : []),
          }),
        }),
        where: () => ({
          limit: async () =>
            fields && "status" in fields && "runnerProfileJson" in fields
              ? [{ status: committedPrior.run.status, runnerProfileJson: committedPrior.run.runnerProfileJson }]
              : [],
          then: (resolve: (rows: unknown[]) => unknown) =>
            Promise.resolve(
              options?.activePriorLease === true
                ? [{ id: "prior-lease", companyId: priorExecution.binding.companyId, heartbeatRunId: priorExecution.binding.runId, provider: "plugin:fixture:tasks", providerLeaseId: "prior-task-id", status: "active", releasedAt: null, cleanupStatus: null, metadata: { driver: "plugin", runnerTaskExecutionStopped: false, runnerTaskLease: true } }]
                : options?.activePriorLease === false
                  ? [{
                      id: "prior-lease",
                      companyId: priorExecution.binding.companyId,
                      heartbeatRunId: priorExecution.binding.runId,
                      provider: "plugin:fixture:tasks",
                      providerLeaseId: "prior-task-id",
                      status: "released",
                      releasedAt: new Date(),
                      cleanupStatus: "success",
                      metadata: {
                        driver: "plugin",
                        runnerTaskExecutionStopped: true,
                        runnerTaskLease: true,
                        remoteExecutionTermination: {
                          schema: "paperclip.remote-termination.v1",
                          companyId: priorExecution.binding.companyId,
                          runId: priorExecution.binding.runId,
                          leaseId: "prior-lease",
                          provider: "plugin:fixture:tasks",
                          providerLeaseId: "prior-task-id",
                          state: "stopped",
                          confirmedAt: new Date().toISOString(),
                        },
                      },
                    }]
                  : [],
            ).then(resolve),
        }),
      }),
    }),
  } as unknown as Db;
}

describe("recoverPluginRunnerCheckpoint on quarantined prior roots", () => {
  const originalStateDir = process.env.PAPERCLIP_RUNNER_STATE_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalStateDir === undefined) delete process.env.PAPERCLIP_RUNNER_STATE_DIR;
    else process.env.PAPERCLIP_RUNNER_STATE_DIR = originalStateDir;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setupQuarantinedPriorRoot(priorRunId: string, nextRunId: string, mode: "warm" | "per_turn" = "warm") {
    const stateDir = mkdtempSync(join(tmpdir(), "paperclip-quarantine-checkpoint-"));
    tempDirs.push(stateDir);
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

    const priorExecution = makeExecution(priorRunId, mode);
    const execution = makeExecution(nextRunId, mode);
    const scoped = scopedRunnerdStateRoot(execution);
    const quarantineDir = join(stateDir, "quarantine");
    const quarantinedRoot = join(quarantineDir, `${basename(scoped)}.identity_indeterminate.1700000000000.1234.00000000-0000-4000-8000-000000000099`);
    mkdirSync(join(quarantinedRoot, "control-plane"), { recursive: true, mode: 0o700 });

    const identity = {
      companyId: execution.binding.companyId,
      issueId: execution.binding.issueId,
      agentId: execution.binding.agentId,
      runId: priorRunId,
      normalizedSessionId: execution.session.normalizedSessionId,
      runnerInstanceId: "prior-runner",
      environmentLeaseId: "prior-lease",
      turnId: "prior-turn",
      itemId: "prior-item",
    };
    writeFileSync(
      join(quarantinedRoot, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity,
        commands: [{ commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" }],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity, payload: { reportedWorkDisposition: "done" } } }],
      }),
      { mode: 0o600 },
    );

    return { stateDir, priorExecution, execution, scoped, quarantineDir, quarantinedRoot, identity };
  }

  it("retires a quarantined settled prior root when provider confirms stopped and sessionStateAvailable: false", async () => {
    const { priorExecution, execution, scoped, quarantineDir, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000001",
      "60000000-0000-4000-8000-000000000002",
    );
    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const runnerTask = vi.fn(async () => {
      throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError({
        executionStopped: true,
        sessionStateAvailable: false,
      });
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    const first = await recoverPluginRunnerCheckpoint(
      { db, execution, runnerExecutionTarget: target as never },
      scoped,
    );
    expect(first).toEqual({ checkpointUnavailable: true, quarantinedOwnerRetired: true });
    expect(existsSync(quarantinedRoot)).toBe(false);
    const retiredEntries = readdirSync(quarantineDir).filter((name) =>
      name.startsWith(`${basename(scoped)}.retired_unavailable.`),
    );
    expect(retiredEntries).toHaveLength(1);
    expect(retiredEntries[0]).toMatch(
      new RegExp(`^${basename(scoped)}\\.retired_unavailable\\.\\d{1,15}\\.\\d{1,10}\\.[0-9a-f-]{36}$`, "i"),
    );
    expect(runnerTask).toHaveBeenCalledTimes(1);

    const second = await recoverPluginRunnerCheckpoint(
      { db, execution, runnerExecutionTarget: target as never },
      scoped,
    );
    expect(second).toBeUndefined();
    expect(runnerTask).toHaveBeenCalledTimes(1);
  });

  it("refuses to retire a quarantined root on predecessor identity mismatch when predecessor lease is still active", async () => {
    const { priorExecution, execution, scoped, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000003",
      "60000000-0000-4000-8000-000000000004",
    );
    const db = await makeFakeDb(priorExecution, { activePriorLease: true });
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockRejectedValue(
      new Error("Plugin Runner retained session is not authorized (reason: predecessor_candidate_missing_identity_mismatch)"),
    );
    const runnerTask = vi.fn(async () => {
      throw new Error("unexpected runnerTask call");
    });
    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    await expect(
      recoverPluginRunnerCheckpoint(
        { db, execution, runnerExecutionTarget: target as never },
        scoped,
      ),
    ).rejects.toThrow(/quarantined_owner_unstopped/);
    expect(existsSync(quarantinedRoot)).toBe(true);
  });

  it("retires a quarantined root on predecessor identity mismatch when predecessor lease ended and owner finished", async () => {
    const { priorExecution, execution, scoped, quarantineDir, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000005",
      "60000000-0000-4000-8000-000000000006",
    );
    const db = await makeFakeDb(priorExecution, { activePriorLease: false });
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockRejectedValue(
      new Error("Plugin Runner retained session is not authorized (reason: predecessor_candidate_missing_identity_mismatch)"),
    );
    const runnerTask = vi.fn(async () => {
      throw new Error("unexpected runnerTask call");
    });
    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    const result = await recoverPluginRunnerCheckpoint(
      { db, execution, runnerExecutionTarget: target as never },
      scoped,
    );
    expect(result).toEqual({ checkpointUnavailable: true, quarantinedOwnerRetired: true });
    expect(existsSync(quarantinedRoot)).toBe(false);
    const retiredEntries = readdirSync(quarantineDir).filter((name) =>
      name.startsWith(`${basename(scoped)}.retired_unavailable.`),
    );
    expect(retiredEntries).toHaveLength(1);
  });

  // A sandbox admits a new task when it is described, and refuses every earlier operation. A task that is still
  // kept after a short break is the same task, so no other task's checkpoint is read.
  it.each([
    { mode: "per_turn", turn: "first run", outcome: "created", saved: false, breakMs: 0, expected: [] },
    { mode: "per_turn", turn: "follow-up after a short break", outcome: "created", saved: true, breakMs: 60_000, expected: ["describe", "read_state"] },
    { mode: "per_turn", turn: "follow-up after a long break", outcome: "created", saved: true, breakMs: 3 * 3_600_000, expected: ["describe", "read_state"] },
    { mode: "warm", turn: "first run", outcome: "created", saved: false, breakMs: 0, expected: [] },
    { mode: "warm", turn: "follow-up after a short break", outcome: "resumed", saved: true, breakMs: 60_000, expected: [] },
    { mode: "warm", turn: "follow-up after a long break", outcome: "created", saved: true, breakMs: 3 * 3_600_000, expected: ["describe", "read_state"] },
  ] as const)("describes a new task before it reads the prior checkpoint: $mode, $turn", async ({ mode, outcome, saved, breakMs, expected }) => {
    const { priorExecution, execution, scoped, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000021", "60000000-0000-4000-8000-000000000022", mode);
    if (!saved) rmSync(quarantinedRoot, { recursive: true });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + breakMs);
    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const operations: string[] = [];
    const runnerTask = vi.fn(async (operation: { kind: string }) => {
      operations.push(operation.kind);
      if (operation.kind === "describe") return { kind: "description", taskId: "next-task", runner: { version: "1", digest: `sha256:${"a".repeat(64)}` } };
      if (operations[0] !== "describe") throw new Error("Sandbox Launcher has not been admitted");
      throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError({ executionStopped: true, sessionStateAvailable: false });
    });
    const onPluginTaskDescribed = vi.fn();
    const target = { kind: "remote" as const, transport: "sandbox" as const, remoteCwd: ".", leaseId: "next-lease", runnerTask,
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "next-task" } };
    const recovered = await recoverPluginRunnerCheckpoint({ db, execution, runnerExecutionTarget: target as never, onPluginTaskDescribed }, scoped);
    expect(recovered).toEqual(expected.length ? { checkpointUnavailable: true, quarantinedOwnerRetired: true } : undefined);
    expect(operations).toEqual(expected);
    expect(onPluginTaskDescribed).toHaveBeenCalledTimes(expected.length ? 1 : 0);
  });

  it("propagates quarantined retirement to priorOwnerRetired in migrateRunnerdStateRootForExecution and expires retired evidence after retention window", async () => {
    const { stateDir, priorExecution, execution, scoped, quarantineDir, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000011",
      "60000000-0000-4000-8000-000000000012",
    );
    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const runnerTask = vi.fn(async () => {
      throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError({
        executionStopped: true,
        sessionStateAvailable: false,
      });
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    const migration = await migrateRunnerdStateRootForExecution({
      db,
      execution,
      allowVerifiedBackup: true,
      allowLocalRecovery: false,
      runnerExecutionTarget: target as never,
      skipWarmRestore: true,
    });
    expect(migration.priorOwnerRetired).toBe(true);
    expect(existsSync(scoped)).toBe(false);
    expect(existsSync(quarantinedRoot)).toBe(false);
    expect(providerSessionReplaceableAfterStateLoss({ goal: null }, execution)).toBe(true);

    const retiredName = readdirSync(quarantineDir).find((name) =>
      name.startsWith(`${basename(scoped)}.retired_unavailable.`),
    );
    expect(retiredName).toBeDefined();
    const retiredPath = join(quarantineDir, retiredName!);
    expect(existsSync(retiredPath)).toBe(true);

    const expiration = nativeHarnessBackupExpirationService(db, {
      duty: "evidence",
      stateBase: stateDir,
      evidenceRetentionDays: 7,
      isSessionBusy: () => false,
    });
    const withinWindow = await expiration.tick({
      now: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    });
    expect(withinWindow.evidenceRemoved).toBe(0);
    expect(existsSync(retiredPath)).toBe(true);

    const pastWindow = await expiration.tick({
      now: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
    });
    expect(pastWindow.evidenceRemoved).toBe(1);
    expect(existsSync(retiredPath)).toBe(false);
  });

  it.each([
    ["omitted sessionStateAvailable", { executionStopped: true }],
    ["executionStopped false", { executionStopped: false, sessionStateAvailable: false }],
  ] as const)("keeps failing closed on quarantined root when %s", async (_label, status) => {
    const { priorExecution, execution, scoped, quarantinedRoot } = setupQuarantinedPriorRoot(
      "60000000-0000-4000-8000-000000000003",
      "60000000-0000-4000-8000-000000000004",
    );
    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const runnerTask = vi.fn(async () => {
      throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError(status);
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    await expect(
      recoverPluginRunnerCheckpoint(
        { db, execution, runnerExecutionTarget: target as never },
        scoped,
      ),
    ).rejects.toThrow("checkpoint_status_unconfirmed");
    expect(existsSync(quarantinedRoot)).toBe(true);
  });

  it.each([
    ["transport_reconnect_grace_exceeded", true],
    ["lease_expired_requires_bootstrap", true],
    ["transport_reconnect_deadline_exceeded", true],
    ["provider_failed", false],
  ] as const)(
    "recovers a stopped plugin Runner checkpoint on a replacement lease when its settled exit reason is %s",
    async (recoverableFailure, shouldSettle) => {
      const stateDir = mkdtempSync(join(tmpdir(), "paperclip-plugin-recoverable-checkpoint-"));
      tempDirs.push(stateDir);
      process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

      const priorRunId = "60000000-0000-4000-8000-000000000031";
      const nextRunId = "60000000-0000-4000-8000-000000000032";
      const priorExecution = makeExecution(priorRunId, "warm");
      const execution = makeExecution(nextRunId, "warm");
      const scoped = scopedRunnerdStateRoot(execution);
      mkdirSync(join(scoped, "control-plane"), { recursive: true, mode: 0o700 });

      const identity = {
        runnerInstanceId: "prior-runner",
        environmentLeaseId: "prior-lease",
        runId: priorRunId,
        normalizedSessionId: execution.session.normalizedSessionId!,
        turnId: "prior-turn",
        itemId: "prior-item",
      };
      writeFileSync(
        join(scoped, "control-plane", "control-plane-state.json"),
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: { ...identity, payload: { reportedWorkDisposition: "done" } } }],
        }),
        { mode: 0o600 },
      );

      const db = await makeFakeDb(priorExecution);
      const nextLeaseRow = {
        lease: {
          id: "next-lease",
          companyId: execution.binding.companyId,
          environmentId: "environment-1",
          providerLeaseId: "next-task",
          provider: "plugin:test.provider:tasks",
          heartbeatRunId: nextRunId,
          issueId: execution.binding.issueId,
          status: "active",
          expiresAt: null as Date | null,
          metadata: { driver: "plugin", pluginId: "plugin-1", driverKey: "tasks", runnerTaskLease: true },
        },
        environment: {
          id: "environment-1",
          config: { pluginKey: "test.provider", driverKey: "tasks", driverConfig: {} },
        },
        run: {
          id: nextRunId,
          agentId: execution.binding.agentId,
          status: "running",
        },
      };
      const priorLeaseCandidate = {
        id: "prior-lease",
        runId: priorRunId,
        metadata: {
          driver: "plugin",
          pluginId: "plugin-1",
          driverKey: "tasks",
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: true,
          runnerTaskIdentity: {
            runnerId: identity.runnerInstanceId,
            leaseId: identity.environmentLeaseId,
            runId: identity.runId,
            sessionId: identity.normalizedSessionId,
            turnId: identity.turnId,
            itemId: identity.itemId,
          },
        },
      };
      const baseSelect = db.select.bind(db);
      const combinedDb = {
        ...db,
        select: (fields?: Record<string, unknown>) => {
          if (fields && "lease" in fields && "environment" in fields && "run" in fields) {
            const chain: any = {
              from: () => chain,
              leftJoin: () => chain,
              where: () => chain,
              limit: async () => [nextLeaseRow],
            };
            return chain;
          }
          if (fields && "id" in fields && "runId" in fields && "metadata" in fields) {
            const chain: any = {
              from: () => chain,
              where: () => chain,
              then: (onFulfilled: (rows: unknown[]) => unknown) => Promise.resolve([priorLeaseCandidate]).then(onFulfilled),
            };
            return chain;
          }
          return baseSelect(fields as never);
        },
      } as unknown as Db;

      vi.spyOn(pluginRegistry, "pluginRegistryService").mockReturnValue({
        getById: vi.fn(async () => ({
          id: "plugin-1",
          pluginKey: "test.provider",
          status: "ready",
          manifestJson: {
            capabilities: ["environment.drivers.register"],
            environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
          },
        })),
        getConfig: vi.fn(async () => null),
      } as never);
      vi.spyOn(pluginTaskResume, "resolvePluginTaskResume").mockResolvedValue("prior-task");
      vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");

      const workers = {
        getWorker: vi.fn(() => ({ supportedMethods: ["environmentTask"] })),
        call: vi.fn(async (_pluginId: string, _method: string, params: { operation: { kind: string } }) => {
          if (params.operation.kind === "describe") {
            return { kind: "description", taskId: "next-task", runner: { version: "1", digest: `sha256:${"a".repeat(64)}` } };
          }
          // Return the raw failed Runner state so executeEnvironmentTask exercises its
          // stoppedSourceCheckpoint + isSettledReadyRunnerState normalization path.
          return {
            kind: "state",
            taskId: "next-task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...identity,
              lifecycle: "recoverable_failure",
              recoverableFailure,
              lastControllerCommandSeq: 1,
              ackedSourceSeq: 3,
              nextSourceSeq: 4,
              outbox: [],
              processedCommands: {
                "turn-start": { commandId: "turn-start", controllerSeq: 1, commandType: "turn.start", status: "completed" },
              },
              pendingTerminalDelivery: null,
              pendingProviderCleanup: null,
              warmTransition: null,
            },
          };
        }),
      };
      const observedReadStates: Array<Record<string, unknown>> = [];
      const runnerTask = vi.fn(async (operation: unknown) => {
        const result = await environmentTaskRuntime.executeEnvironmentTask(combinedDb, workers as never, {
          companyId: execution.binding.companyId,
          leaseId: "next-lease",
          operation: operation as never,
        });
        if (result.kind === "state") observedReadStates.push(result.state);
        return result;
      });

      const target = {
        kind: "remote" as const,
        transport: "sandbox" as const,
        remoteCwd: ".",
        leaseId: "next-lease",
        runnerTask,
        sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
      };

      if (shouldSettle) {
        await expect(
          recoverPluginRunnerCheckpoint({ db: combinedDb, execution, runnerExecutionTarget: target as never }, scoped),
        ).resolves.toBeUndefined();
        expect(observedReadStates).toEqual([
          expect.objectContaining({
            ...identity,
            lifecycle: "suspended",
            recoverableFailure: null,
          }),
        ]);
        expect(JSON.parse(readFileSync(join(scoped, "plugin-runner-state.json"), "utf8"))).toEqual({
          schema: "paperclip.runner.durable.state.v1",
          lifecycle: "suspended",
          ...identity,
        });
      } else {
        await expect(
          recoverPluginRunnerCheckpoint({ db: combinedDb, execution, runnerExecutionTarget: target as never }, scoped),
        ).rejects.toThrow("runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: checkpoint_not_settled");
        expect(observedReadStates).toEqual([
          expect.objectContaining({
            ...identity,
            lifecycle: "recoverable_failure",
            recoverableFailure: "provider_failed",
          }),
        ]);
        expect(existsSync(join(scoped, "plugin-runner-state.json"))).toBe(false);
      }
    },
  );

  it("recovers a settled plugin Runner checkpoint when a failed warm adoption left a trailing recovery-probe runner.drain", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "paperclip-plugin-trailing-drain-"));
    tempDirs.push(stateDir);
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

    const priorRunId = "60000000-0000-4000-8000-000000000041";
    const nextRunId = "60000000-0000-4000-8000-000000000042";
    const priorExecution = makeExecution(priorRunId, "warm");
    const execution = makeExecution(nextRunId, "warm");
    const scoped = scopedRunnerdStateRoot(execution);
    mkdirSync(join(scoped, "control-plane"), { recursive: true, mode: 0o700 });

    const identity = {
      runnerInstanceId: "prior-runner",
      environmentLeaseId: "prior-lease",
      runId: priorRunId,
      normalizedSessionId: execution.session.normalizedSessionId!,
      turnId: "prior-turn",
      itemId: "prior-item",
    };
    writeFileSync(
      join(scoped, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity,
        commands: [
          { commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" },
          { commandId: "command_resume_probe_0123456789abcdef", controllerSeq: 2, type: "runner.drain", status: "pending", payload: {} },
        ],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity, payload: { reportedWorkDisposition: "done" } } }],
      }),
      { mode: 0o600 },
    );

    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const runnerTask = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "describe") {
        return { kind: "description", taskId: "next-task", runner: { version: "1", digest: `sha256:${"a".repeat(64)}` } };
      }
      return {
        kind: "state",
        taskId: "next-task",
        state: {
          schema: "paperclip.runner.durable.state.v1",
          ...identity,
          lifecycle: "suspended",
          lastControllerCommandSeq: 1,
          ackedSourceSeq: 3,
          nextSourceSeq: 4,
          outbox: [],
          processedCommands: {
            "turn-start": { commandId: "turn-start", controllerSeq: 1, commandType: "turn.start", status: "completed" },
          },
          pendingTerminalDelivery: null,
          pendingProviderCleanup: null,
          warmTransition: null,
        },
      };
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    await expect(
      recoverPluginRunnerCheckpoint({ db, execution, runnerExecutionTarget: target as never }, scoped),
    ).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(join(scoped, "plugin-runner-state.json"), "utf8"))).toEqual({
      schema: "paperclip.runner.durable.state.v1",
      lifecycle: "suspended",
      ...identity,
    });
  });

  it("recovers a settled plugin checkpoint on a fresh replacement sandbox when a prior warm-adoption probe runner.drain definitively failed", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "paperclip-plugin-failed-probe-"));
    tempDirs.push(stateDir);
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

    const priorRunId = "60000000-0000-4000-8000-000000000051";
    const nextRunId = "60000000-0000-4000-8000-000000000052";
    const priorExecution = makeExecution(priorRunId, "warm");
    const execution = makeExecution(nextRunId, "warm");
    const scoped = scopedRunnerdStateRoot(execution);
    mkdirSync(join(scoped, "control-plane"), { recursive: true, mode: 0o700 });

    const identity = {
      runnerInstanceId: "prior-runner",
      environmentLeaseId: "prior-lease",
      runId: priorRunId,
      normalizedSessionId: execution.session.normalizedSessionId!,
      turnId: "prior-turn",
      itemId: "prior-item",
    };
    writeFileSync(
      join(scoped, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity,
        commands: [
          { commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" },
          {
            commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
            controllerSeq: 2,
            type: "runner.drain",
            status: "failed",
            payload: {},
            result: {
              commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
              commandType: "runner.drain",
              controllerSeq: 2,
              status: "failed",
              result: {
                code: "command_execution_failed",
                message: "failed to resume Codex provider: failed to start codex provider: Codex thread/resume response timed out",
              },
            },
          },
        ],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity, payload: { reportedWorkDisposition: "done" } } }],
      }),
      { mode: 0o600 },
    );

    const db = await makeFakeDb(priorExecution);
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("prior-task");
    const runnerTask = vi.fn(async (operation: { kind: string }) => {
      if (operation.kind === "describe") {
        return { kind: "description", taskId: "next-task", runner: { version: "1", digest: `sha256:${"a".repeat(64)}` } };
      }
      return {
        kind: "state",
        taskId: "next-task",
        state: {
          schema: "paperclip.runner.durable.state.v1",
          ...identity,
          lifecycle: "suspended",
          lastControllerCommandSeq: 1,
          ackedSourceSeq: 3,
          nextSourceSeq: 4,
          outbox: [],
          processedCommands: {
            "turn-start": { commandId: "turn-start", controllerSeq: 1, commandType: "turn.start", status: "completed" },
          },
          pendingTerminalDelivery: null,
          pendingProviderCleanup: null,
          warmTransition: null,
        },
      };
    });

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    await expect(
      recoverPluginRunnerCheckpoint({ db, execution, runnerExecutionTarget: target as never }, scoped),
    ).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(join(scoped, "plugin-runner-state.json"), "utf8"))).toEqual({
      schema: "paperclip.runner.durable.state.v1",
      lifecycle: "suspended",
      ...identity,
    });
  });

  it("still fails closed with journal_not_settled when a trailing recovery-probe runner.drain is execution_indeterminate", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "paperclip-plugin-indeterminate-probe-"));
    tempDirs.push(stateDir);
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

    const priorRunId = "60000000-0000-4000-8000-000000000061";
    const nextRunId = "60000000-0000-4000-8000-000000000062";
    const priorExecution = makeExecution(priorRunId, "warm");
    const execution = makeExecution(nextRunId, "warm");
    const scoped = scopedRunnerdStateRoot(execution);
    mkdirSync(join(scoped, "control-plane"), { recursive: true, mode: 0o700 });

    const identity = {
      runnerInstanceId: "prior-runner",
      environmentLeaseId: "prior-lease",
      runId: priorRunId,
      normalizedSessionId: execution.session.normalizedSessionId!,
      turnId: "prior-turn",
      itemId: "prior-item",
    };
    writeFileSync(
      join(scoped, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity,
        commands: [
          { commandId: "turn-start", controllerSeq: 1, type: "turn.start", status: "completed" },
          {
            commandId: "command_resume_probe_indeterminate",
            controllerSeq: 2,
            type: "runner.drain",
            status: "failed",
            payload: {},
            result: {
              commandId: "command_resume_probe_indeterminate",
              commandType: "runner.drain",
              controllerSeq: 2,
              status: "failed",
              result: { code: "execution_indeterminate", message: "ambiguous drain outcome" },
            },
          },
        ],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity, payload: { reportedWorkDisposition: "done" } } }],
      }),
      { mode: 0o600 },
    );

    const db = await makeFakeDb(priorExecution);
    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: ".",
      leaseId: "next-lease",
      runnerTask: vi.fn(),
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId: "next-task" },
    };

    await expect(
      recoverPluginRunnerCheckpoint({ db, execution, runnerExecutionTarget: target as never }, scoped),
    ).rejects.toThrow("runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: journal_not_settled");
  });
});
