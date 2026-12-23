import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSONRPC_ERROR_CODES, JsonRpcCallError } from "@paperclipai/plugin-sdk";
import { executionWorkspaces, environmentLeases, issues, type Db } from "@paperclipai/db";
import { executeEnvironmentTask, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE } from "../services/environment-task-runtime.js";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import { nativeSessionFailureSourceCode } from "../services/native-runtime/native-session-executor.js";
import { PluginWorkerUnavailableError } from "../services/plugin-worker-unavailable-error.js";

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
vi.mock("../services/sandbox-creation-operations.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/sandbox-creation-operations.js")>();
  return {
    ...actual,
    createOwnedSandbox: vi.fn(async (_db, _owner, create) => {
      const lease = await create({ id: "creation-1", runId: "run" });
      return { ...lease, metadata: { ...lease.metadata, creationOperationId: "creation-1" } };
    }),
    recordSandboxCreationResource: vi.fn(async () => {}),
    queueSandboxCreationCleanup: vi.fn(async () => {}),
  };
});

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
  const db = {
    select: () => query,
    update: () => update,
    transaction: vi.fn(async (write: (tx: Db) => Promise<unknown>) => write(db as unknown as Db)),
  };
  return db as unknown as Db;
}

function makeWorker(result: unknown = { kind: "accepted", taskId: "attempt-1" }) {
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

describe("executeEnvironmentTask non-RPC pluginTaskError classification", () => {
  it("preserves worker_unavailable metadata when workers.call throws PluginWorkerUnavailableError", async () => {
    const workers = makeWorker();
    workers.call.mockRejectedValueOnce(new PluginWorkerUnavailableError({
      pluginId: "original",
      workerStatus: "stopped",
      message: "Cannot call \"environmentTask\" — worker is stopped with secret-worker-detail",
    }));

    const err = await executeEnvironmentTask(makeDb(), workers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
    }).catch(caught => caught);

    expect(err.pluginTaskError).toEqual({
      operation: "describe",
      rpcErrorCode: "worker_unavailable",
      cause: "worker_unavailable",
      retryable: true,
    });
    expect(nativeSessionFailureSourceCode(err)).toBe(PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE);
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain("secret-worker-detail");
  });

  it("classifies pre-entry expired NativeExecutionContext as timeout without swallowing scope mismatches", async () => {
    const workers = makeWorker();
    const expiredContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      0,
    );
    try {
      const expiredErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: expiredContext,
      }).catch(caught => caught);

      expect(expiredErr.pluginTaskError).toEqual({
        operation: "describe",
        rpcErrorCode: "timeout",
        cause: "rpc_timeout",
        retryable: true,
      });
    } finally {
      expiredContext.finish();
    }

    const wrongScope = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "other-run" } } as never,
      1_000,
    );
    try {
      const scopeErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: wrongScope,
      }).catch(caught => caught);

      expect(scopeErr.message).toBe("native_execution_context_scope_mismatch");
      expect(scopeErr.pluginTaskError).toBeUndefined();
    } finally {
      wrongScope.finish();
    }
  });

  it("classifies mid-call expired and pre-entry finished NativeExecutionContext errors", async () => {
    const workers = makeWorker();
    const midCallExpired = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      1_000,
    );
    workers.call.mockImplementationOnce(async (...args: any[]) => {
      args[5]?.();
      midCallExpired.abort(new Error("native_execution_startup_expired"));
      return { kind: "description", taskId: "attempt-1", runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` } };
    });
    try {
      const midCallErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: midCallExpired,
      }).catch(caught => caught);

      expect(midCallErr.pluginTaskError).toEqual({
        operation: "describe",
        rpcErrorCode: "timeout",
        cause: "rpc_timeout",
        retryable: true,
      });
    } finally {
      midCallExpired.finish();
    }

    const finishedContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      1_000,
    );
    finishedContext.finish();
    const completedErr = await executeEnvironmentTask(makeDb(), workers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
      executionContext: finishedContext,
    }).catch(caught => caught);

    expect(completedErr.pluginTaskError).toEqual({
      operation: "describe",
      rpcErrorCode: "worker_unavailable",
      cause: "worker_unavailable",
      retryable: true,
    });
  });

  it("classifies transport projection failures and IPC send failures without leaking details", async () => {
    const workers = makeWorker();
    const projectionContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      1_000,
    );
    projectionContext.pluginSupported = true;
    state.identity.mockResolvedValueOnce(null);
    try {
      const projectionErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: projectionContext,
      }).catch(caught => caught);

      expect(projectionErr.pluginTaskError).toEqual({
        operation: "describe",
        rpcErrorCode: "worker_unavailable",
        cause: "upstream_transport_error",
        retryable: true,
      });
    } finally {
      projectionContext.finish();
    }

    workers.call.mockRejectedValueOnce(new Error('Failed to send "environmentTask" to worker: secret-pipe-detail'));
    const sendErr = await executeEnvironmentTask(makeDb(), workers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
    }).catch(caught => caught);

    expect(sendErr.pluginTaskError).toEqual({
      operation: "describe",
      rpcErrorCode: "worker_unavailable",
      cause: "upstream_transport_error",
      retryable: true,
    });
    expect(JSON.stringify({ ...sendErr, message: sendErr.message })).not.toContain("secret-pipe-detail");
  });

  it("classifies sandbox replacement failures inside describe without leaking details", async () => {
    const reusedRow = makeRow();
    Object.assign(reusedRow.lease, { provider: "sandbox" });
    Object.assign(reusedRow.lease.metadata, { runnerTaskReused: true, runnerTaskDispatched: true });
    const replacementWorkers = makeWorker();
    replacementWorkers.call
      .mockResolvedValueOnce({ kind: "status", taskId: "attempt-1", phase: "completed", executionStopped: true, sessionStateAvailable: false })
      .mockResolvedValueOnce({ kind: "accepted", taskId: "attempt-1" })
      .mockRejectedValueOnce(new Error("replacement failure with secret-replacement-token"));

    const replacementErr = await executeEnvironmentTask(makeDb(reusedRow), replacementWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
    }).catch(caught => caught);

    expect(replacementWorkers.call).toHaveBeenCalledTimes(3);
    expect(replacementErr.pluginTaskError).toEqual({
      operation: "describe",
      rpcErrorCode: "unknown",
      cause: "worker_exception",
      retryable: true,
    });
    expect(JSON.stringify({ ...replacementErr, message: replacementErr.message })).not.toContain("secret-replacement-token");

    // When the worker manager rejects with a fresh INTERNAL_ERROR after observe() fails,
    // the original observeError must still propagate without retryable classification.
    const observeWorkers = makeWorker();
    observeWorkers.call
      .mockResolvedValueOnce({ kind: "status", taskId: "attempt-1", phase: "completed", executionStopped: true, sessionStateAvailable: false })
      .mockResolvedValueOnce({ kind: "accepted", taskId: "attempt-1" })
      .mockImplementationOnce(async (...args: any[]) => {
        args[5]?.();
        const observe = args[7] as ((result: any) => Promise<void>) | undefined;
        try {
          await observe?.({ providerLeaseId: "attempt-1" });
        } catch {
          throw new JsonRpcCallError({
            code: JSONRPC_ERROR_CODES.INTERNAL_ERROR,
            message: "Plugin result could not be recorded",
          });
        }
        return { providerLeaseId: "attempt-1" };
      });
    const observeContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      5_000,
    );
    try {
      const observeErr = await executeEnvironmentTask(makeDb(reusedRow), observeWorkers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: observeContext,
      }).catch(caught => caught);

      expect(observeErr.pluginTaskError).toEqual({ operation: "describe" });
      expect(observeErr.pluginTaskError.retryable).toBeUndefined();
      expect(observeErr.pluginTaskError.rpcErrorCode).toBeUndefined();
      expect(nativeSessionFailureSourceCode(observeErr)).toBe("native_session_interrupted");
    } finally {
      observeContext.finish();
    }
  });

  it("does not mark non-timeout context aborts or result validation failures as retryable", async () => {
    const workers = makeWorker();
    const abortedContext = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      1_000,
    );
    abortedContext.abort(new Error("native_session_lease_lost"));
    try {
      const abortErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: abortedContext,
      }).catch(caught => caught);

      expect(abortErr.message).toBe("native_session_lease_lost");
      expect(abortErr.pluginTaskError).toBeUndefined();
      expect(nativeSessionFailureSourceCode(abortErr)).toBe("native_session_interrupted");
    } finally {
      abortedContext.finish();
    }

    const mismatchedResultWorkers = makeWorker({ kind: "description", taskId: "wrong-task-id", runner: { version: "v1", digest: `sha256:${"a".repeat(64)}` } });
    const parseErr = await executeEnvironmentTask(makeDb(), mismatchedResultWorkers as never, {
      companyId: "company",
      leaseId,
      operation: { kind: "describe" },
    }).catch(caught => caught);

    expect(parseErr.pluginTaskError).toEqual({ operation: "describe" });
    expect(parseErr.pluginTaskError.retryable).toBeUndefined();
    expect(parseErr.pluginTaskError.rpcErrorCode).toBeUndefined();
    expect(nativeSessionFailureSourceCode(parseErr)).toBe("native_session_interrupted");

    const midCallAborted = new NativeExecutionContext(
      { binding: { companyId: "company", agentId: "agent", runId: "run" } } as never,
      1_000,
    );
    workers.call.mockImplementationOnce(async (...args: any[]) => {
      args[5]?.();
      midCallAborted.abort(new Error("native_session_lease_lost"));
      return { kind: "description", taskId: "attempt-1", runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` } };
    });
    try {
      const midCallAbortErr = await executeEnvironmentTask(makeDb(), workers as never, {
        companyId: "company",
        leaseId,
        operation: { kind: "describe" },
        executionContext: midCallAborted,
      }).catch(caught => caught);

      expect(midCallAbortErr.pluginTaskError).toEqual({ operation: "describe" });
      expect(midCallAbortErr.pluginTaskError.retryable).toBeUndefined();
      expect(midCallAbortErr.pluginTaskError.rpcErrorCode).toBeUndefined();
      expect(nativeSessionFailureSourceCode(midCallAbortErr)).toBe("native_session_interrupted");
    } finally {
      midCallAborted.finish();
    }
  });
});
