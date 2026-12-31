import { beforeEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, executionWorkspaces, issues, type Db } from "@paperclipai/db";
import { executeEnvironmentTask } from "../services/environment-task-runtime.js";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import { createPluginRunnerTaskOwner } from "../services/native-runtime/plugin-runner-task.js";

const state = vi.hoisted(() => ({ plugin: {} as any, identity: vi.fn(), config: vi.fn() }));
vi.mock("../services/provider-fresh-workspace.js", () => ({
  stageProviderFreshWorkspace: async (input: { existing: unknown }) => input.existing,
  releaseProviderRecoveryTransfers: vi.fn(),
}));
vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => ({ getById: vi.fn(async () => state.plugin), getConfig: state.config }),
}));
vi.mock("../services/plugin-agent-runtime-state.js", () => ({
  pluginAgentRuntimeIdentity: state.identity,
}));

const leaseId = "10000000-0000-4000-8000-000000000001";
const projectId = "10000000-0000-4000-8000-000000000002";

const makeRow = () => ({
  lease: {
    id: leaseId,
    companyId: "company",
    environmentId: "environment",
    providerLeaseId: "attempt-1",
    heartbeatRunId: "run",
    issueId: "issue",
    status: "active",
    expiresAt: null as Date | null,
    metadata: {
      driver: "plugin",
      pluginId: "original",
      driverKey: "tasks",
      runnerTaskProjectAuthValidation: {
        configurationId: "configuration",
        provider: "openai",
        projectIds: [projectId],
      },
    } as Record<string, unknown>,
  },
  environment: {
    id: "environment",
    config: { pluginKey: "test.provider", driverKey: "tasks", driverConfig: {} },
  } as { id: string; config: Record<string, unknown> } | null,
  run: { id: "run", agentId: "agent", status: "running" } as { id: string; agentId: string; status: string } | null,
});

function makeDb(value: ReturnType<typeof makeRow> = makeRow()) {
  let selectedRows: unknown[] = [{ id: projectId }];
  let selectedTable: unknown = null;
  const query: any = {
    from: (table: unknown) => {
      selectedTable = table;
      selectedRows = table === executionWorkspaces ? [] : table === environmentLeases ? [] : [{ id: projectId }];
      return query;
    },
    leftJoin: () => query,
    where: vi.fn(() => query),
    limit: () => Promise.resolve(selectedTable === issues ? [{ id: "issue" }] : [value]),
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(selectedRows).then(resolve),
  };
  const update: any = {
    set: () => update,
    where: () => update,
    returning: async () => [{ id: leaseId, metadata: value.lease.metadata, heartbeatRunId: value.lease.heartbeatRunId }],
    then: (resolve: (val: unknown) => unknown) => Promise.resolve([]).then(resolve),
  };
  return {
    select: () => query,
    update: () => update,
    transaction: vi.fn(async (write: (tx: Db) => Promise<unknown>) => write(makeDb(value))),
  } as unknown as Db;
}

function makeWorker(result: unknown) {
  return {
    getWorker: vi.fn(() => ({ supportedMethods: ["environmentTask"], processToken: "proc-1" })),
    call: vi.fn(async () => result),
  };
}

beforeEach(() => {
  state.identity.mockReset().mockResolvedValue({ instanceSecrets: { launcher: "synthetic-transient-binding" } });
  state.config.mockReset().mockResolvedValue({ configJson: { endpoint: "synthetic" } });
  state.plugin = {
    id: "original",
    pluginKey: "test.provider",
    status: "ready",
    manifestJson: {
      capabilities: ["environment.drivers.register"],
      environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    },
  };
});

describe("executeEnvironmentTask RPC timeouts", () => {
  it("gives standalone check_project_auth without executionContext the 60s prepare/auth budget during post-restart adoption", async () => {
    const authResult = {
      kind: "project_auth",
      taskId: "attempt-1",
      configurationId: "configuration",
      provider: "openai",
      allowed: true,
    };
    const workers = makeWorker(authResult);
    const db = makeDb();
    const adoptIdentity = {
      runnerInstanceId: "runner",
      environmentLeaseId: leaseId,
      runId: "run",
      normalizedSessionId: "session",
      turnId: "turn",
      itemId: "item",
    };

    const owner = createPluginRunnerTaskOwner({
      taskId: "attempt-1",
      task: (operation, options) =>
        executeEnvironmentTask(db, workers as never, {
          companyId: "company",
          leaseId,
          operation: operation as Parameters<typeof executeEnvironmentTask>[2]["operation"],
          ...(options?.expectedTaskId ? { expectedTaskId: options.expectedTaskId } : {}),
        }),
      projectIds: [projectId],
      harness: "codex",
      projectAuthCheckVersion: 1,
      adoptIdentity,
    });

    await expect(owner.driver.authorizeRunnerAdoption!("configuration", adoptIdentity)).resolves.toBeUndefined();
    expect(workers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({
        operation: {
          kind: "check_project_auth",
          configurationId: "configuration",
          provider: "openai",
          projectIds: [projectId],
        },
      }),
      60_000,
    );
  });

  it("uses the executionContext deadline for check_project_auth when executionContext is active", async () => {
    const authResult = {
      kind: "project_auth",
      taskId: "attempt-1",
      configurationId: "configuration",
      provider: "openai",
      allowed: true,
    };
    const workers = makeWorker(authResult);
    workers.call.mockImplementation(async (...args: any[]) => {
      args[5]?.();
      return authResult;
    });
    const context = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      95_000,
    );
    context.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(makeDb(), workers as never, {
          companyId: "company",
          leaseId,
          operation: {
            kind: "check_project_auth",
            configurationId: "configuration",
            provider: "openai",
            projectIds: [projectId],
          },
          executionContext: context,
        }),
      ).resolves.toEqual(authResult);
      const timeout = (workers.call.mock.calls[0] as unknown as any[])[3] as number;
      expect(timeout).toBeGreaterThan(90_000);
      expect(timeout).toBeLessThanOrEqual(95_000);
    } finally {
      context.finish();
    }
  });

  it("caps check_project_auth at 60s when an unprojected executionContext has a longer deadline", async () => {
    const authResult = {
      kind: "project_auth",
      taskId: "attempt-1",
      configurationId: "configuration",
      provider: "openai",
      allowed: true,
    };
    const workers = makeWorker(authResult);
    workers.call.mockImplementation(async (...args: any[]) => {
      args[5]?.();
      return authResult;
    });
    const context = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      120_000,
    );
    // pluginSupported defaults to false, so executionContext projection is omitted.
    try {
      await expect(
        executeEnvironmentTask(makeDb(), workers as never, {
          companyId: "company",
          leaseId,
          operation: {
            kind: "check_project_auth",
            configurationId: "configuration",
            provider: "openai",
            projectIds: [projectId],
          },
          executionContext: context,
        }),
      ).resolves.toEqual(authResult);
      const callArgs = workers.call.mock.calls[0] as unknown as any[];
      expect(callArgs[3]).toBe(60_000);
    } finally {
      context.finish();
    }
  });

  it("preserves existing standalone timeouts for sibling operations without executionContext", async () => {
    const connectionResult = {
      kind: "connection",
      taskId: "attempt-1",
      endpoint: {
        kind: "authenticated_websocket",
        websocketUrl: "wss://runner.example.test/connect",
        generation: "attempt-1",
        secretHeaders: [{ name: "Authorization", value: "Bearer fixture" }],
      },
    };
    const connectionWorkers = makeWorker(connectionResult);
    await executeEnvironmentTask(makeDb(), connectionWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "connection" },
    });
    expect(connectionWorkers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({ operation: { kind: "connection" } }),
      15_000,
    );

    const statusWorkers = makeWorker({ kind: "status", taskId: "attempt-1", phase: "running", executionStopped: false });
    await executeEnvironmentTask(makeDb(), statusWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "status" },
    });
    expect(statusWorkers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({ operation: { kind: "status" } }),
      15_000,
    );

    state.plugin.manifestJson.environmentDrivers[0].sessionHandoffVersion = 1;
    const describeWorkers = makeWorker({
      kind: "description",
      taskId: "attempt-1",
      runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
    });
    await executeEnvironmentTask(makeDb(), describeWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
    });
    expect(describeWorkers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({ operation: { kind: "describe" } }),
      90_000,
    );
  });

  it("gives stop operations a 30s timeout while keeping status and connection at 15s", async () => {
    const stopWorkers = makeWorker({ kind: "accepted", taskId: "attempt-1" });
    await executeEnvironmentTask(makeDb(), stopWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "stop" },
    });
    expect(stopWorkers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({ operation: { kind: "stop" } }),
      30_000,
    );
  });

  it("gives submit the 60s launch budget standalone and caps it by an active executionContext deadline", async () => {
    const submitOperation = {
      kind: "submit" as const,
      preparedLaunchId: "configuration",
      projectIds: [projectId],
      bootstrapTicket: "transient-test-ticket",
      runner: {
        protocolMin: 1,
        protocolMax: 1,
        harness: "codex",
        runnerId: "runner",
        leaseId,
        runId: "run",
        sessionId: "session",
        turnId: "turn",
        itemId: "item",
      },
      launch: {
        runnerVersion: "0.0.1",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        maxOutboxBytes: 65_536,
        p0ReserveBytes: 16_384,
        maxRuntimeMs: 60_000,
        maxLifetimeMs: 60_000,
        reconnectGraceMs: 5_000,
        lifecyclePolicy: { mode: "per_turn" as const, idleTimeoutMs: null },
      },
    };
    const accepted = { kind: "accepted", taskId: "attempt-1" };

    const standaloneWorkers = makeWorker(accepted);
    await expect(
      executeEnvironmentTask(makeDb(), standaloneWorkers as never, {
        companyId: "company",
        leaseId,
        operation: submitOperation,
      }),
    ).resolves.toEqual(accepted);
    expect(standaloneWorkers.call).toHaveBeenCalledWith(
      "original",
      "environmentTask",
      expect.objectContaining({ operation: submitOperation }),
      60_000,
    );

    const longContextWorkers = makeWorker(accepted);
    longContextWorkers.call.mockImplementation(async (...args: any[]) => {
      args[5]?.();
      return accepted;
    });
    const longContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      120_000,
    );
    longContext.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(makeDb(), longContextWorkers as never, {
          companyId: "company",
          leaseId,
          operation: submitOperation,
          executionContext: longContext,
        }),
      ).resolves.toEqual(accepted);
      expect((longContextWorkers.call.mock.calls[0] as unknown as any[])[3]).toBe(60_000);
    } finally {
      longContext.finish();
    }

    const shortContextWorkers = makeWorker(accepted);
    shortContextWorkers.call.mockImplementation(async (...args: any[]) => {
      args[5]?.();
      return accepted;
    });
    const shortContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      25_000,
    );
    shortContext.pluginSupported = true;
    try {
      await expect(
        executeEnvironmentTask(makeDb(), shortContextWorkers as never, {
          companyId: "company",
          leaseId,
          operation: submitOperation,
          executionContext: shortContext,
        }),
      ).resolves.toEqual(accepted);
      const boundedTimeout = (shortContextWorkers.call.mock.calls[0] as unknown as any[])[3] as number;
      expect(boundedTimeout).toBeGreaterThan(20_000);
      expect(boundedTimeout).toBeLessThanOrEqual(25_000);
    } finally {
      shortContext.finish();
    }
  });
});
