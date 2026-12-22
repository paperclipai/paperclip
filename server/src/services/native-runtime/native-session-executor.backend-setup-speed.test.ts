import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseNativeExecutionInput } from "@paperclipai/paperclip-runner";
import type { Db } from "@paperclipai/db";
import * as assignedMcpToolsModule from "./assigned-mcp-tools.js";
import * as currentWakeCommentsModule from "./current-wake-comments.js";
import * as nativeControllerRecoveryModule from "./native-controller-recovery.js";
import * as nativeReviewAssignmentModule from "./native-review-participant.js";
import * as runtimeApiModule from "../../runtime-api.js";
import { createRunnerdBackend } from "./native-session-executor.js";
import {
  computePrewarmSkillDigest,
  defaultPrewarmPluginReadinessCache,
} from "./prewarm-plugin-readiness-cache.js";

function makeExecution(cwd: string, runId: string) {
  return parseNativeExecutionInput({
    schema: "paperclip.native-execution-input.v1",
    binding: {
      companyId: "00000000-0000-4000-8000-000000000001",
      agentId: "00000000-0000-4000-8000-000000000002",
      issueId: "00000000-0000-4000-8000-000000000003",
      runId,
      executionWorkspaceId: "workspace-1",
    },
    workspace: {
      cwd,
      branchName: null,
      repoUrl: null,
      repoRef: null,
    },
    task: {
      identifier: "PAP-SPEED",
      title: "Reply briefly",
      description: null,
      prompt: "Reply briefly.",
      workMode: "standard",
    },
    provider: {
      kind: "codex",
      model: "gpt-5.4",
    },
    session: {
      driverKind: "codex_app_server",
      protocolVersion: 1,
      normalizedSessionId: `session-${runId}`,
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    },
    completionContract: {
      id: "contract",
      sha256: "sha",
      schemaVersion: "paperclip.completion-contract.v1",
      contract: {
        revision: "1",
        objective: "Reply briefly.",
        criteria: [{ id: "objective", requirement: "The session completes." }],
      },
    },
    interactionResponses: [],
    credentialBindings: [],
  });
}

function makeFakeDb(reviewContextSnapshot: Record<string, unknown> | null = null): Db {
  const selectChain = (rows: unknown[]) => ({
    from: () => ({
      innerJoin: () => ({
        where: () => ({
          limit: () => Promise.resolve(rows),
        }),
      }),
      where: () => {
        const result = Promise.resolve(rows) as Promise<unknown[]> & {
          limit: () => Promise<unknown[]>;
          orderBy: () => { limit: () => Promise<unknown[]> };
        };
        result.limit = () => Promise.resolve(rows);
        result.orderBy = () => ({ limit: () => Promise.resolve(rows) });
        return result;
      },
    }),
  });
  let selectCall = 0;
  return {
    select: (fields?: Record<string, unknown>) => {
      selectCall += 1;
      if (fields && "contextSnapshot" in fields) {
        return selectChain(reviewContextSnapshot ? [{ contextSnapshot: reviewContextSnapshot }] : []);
      }
      return selectChain([]);
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      select: () => selectChain([]),
      insert: () => ({ values: () => ({ onConflictDoNothing: () => Promise.resolve([]) }) }),
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    }),
    insert: () => ({ values: () => ({ onConflictDoNothing: () => Promise.resolve([]) }) }),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    delete: () => ({ where: () => Promise.resolve([]) }),
    __selectCallCount: () => selectCall,
  } as unknown as Db;
}

describe("backend setup speed optimizations", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function withTempStateAndWorkspace() {
    vi.spyOn(runtimeApiModule, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(assignedMcpToolsModule, "getAssignedMcpGateway").mockReturnValue({} as never);
    const dir = await mkdtemp(join(tmpdir(), "paperclip-backend-setup-speed-"));
    tempDirs.push(dir);
    const fakeRunnerBinary = join(dir, "paperclip-runnerd");
    await writeFile(fakeRunnerBinary, "#!/bin/sh\nexit 0\n");
    await chmod(fakeRunnerBinary, 0o755);
    const prevStateDir = process.env.PAPERCLIP_RUNNER_STATE_DIR;
    const prevRunnerBinary = process.env.PAPERCLIP_RUNNER_BINARY;
    process.env.PAPERCLIP_RUNNER_STATE_DIR = join(dir, "state");
    process.env.PAPERCLIP_RUNNER_BINARY = fakeRunnerBinary;
    return {
      workspace: dir,
      restore: () => {
        if (prevStateDir === undefined) delete process.env.PAPERCLIP_RUNNER_STATE_DIR;
        else process.env.PAPERCLIP_RUNNER_STATE_DIR = prevStateDir;
        if (prevRunnerBinary === undefined) delete process.env.PAPERCLIP_RUNNER_BINARY;
        else process.env.PAPERCLIP_RUNNER_BINARY = prevRunnerBinary;
      },
    };
  }

  it("skips duplicate wake_binding lookup when preResolvedWakeComments is provided", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      const wakeSpy = vi.spyOn(currentWakeCommentsModule, "resolveCurrentWakeCommentsBinding")
        .mockResolvedValue(null);
      const runId1 = "10000000-0000-4000-8000-000000000001";
      const runId2 = "10000000-0000-4000-8000-000000000002";

      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, runId1),
        runnerInstanceId: "runner-1",
        preResolvedWakeComments: { value: null },
      });
      expect(wakeSpy).not.toHaveBeenCalled();

      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, runId2),
        runnerInstanceId: "runner-2",
      });
      expect(wakeSpy).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it("parallelizes prepareRunnerEnvironment and assigned_mcp discovery and records controller spans", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      let envStarted = false;
      let mcpStarted = false;
      let overlapObserved = false;
      const recordedPhases: string[] = [];

      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockImplementation(async () => {
        mcpStarted = true;
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (envStarted) overlapObserved = true;
        return {
          definitions: () => [],
          has: () => false,
          execute: async () => ({ result: null }),
          close: () => {},
        };
      });

      const runId = "10000000-0000-4000-8000-000000000003";
      const timeController = async <T>(phase: string, work: () => T | Promise<T>): Promise<T> => {
        recordedPhases.push(phase);
        return await work();
      };

      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, runId),
        runnerInstanceId: "runner-3",
        preResolvedWakeComments: { value: null },
        timeController: timeController as never,
        runnerEnvironment: {
          PAPERCLIP_NATIVE_MCP_NAME: "assigned",
          PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
          PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
        },
        prepareRunnerEnvironment: async () => {
          envStarted = true;
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (mcpStarted) overlapObserved = true;
          return {
            PAPERCLIP_NATIVE_MCP_NAME: "assigned",
            PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
            PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
          };
        },
      });

      expect(overlapObserved).toBe(true);
      expect(recordedPhases).toContain("assigned_mcp");
      expect(recordedPhases).toContain("tool_authority");
      expect(recordedPhases).not.toContain("wake_binding");
    } finally {
      env.restore();
    }
  });

  it("closes speculatively started assigned_mcp tools on nativeReview runs", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      const closeSpy = vi.fn();
      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [{ name: "assigned_secret_tool", description: "test", inputSchema: { type: "object" } }],
        has: () => true,
        execute: async () => ({ result: null }),
        close: closeSpy,
      });
      vi.spyOn(nativeReviewAssignmentModule, "getNativeReviewAssignment").mockResolvedValue({
        reviewId: "rev-1",
      } as never);

      const runId = "10000000-0000-4000-8000-000000000004";
      await createRunnerdBackend({
        db: makeFakeDb({
          nativeReviewInteractionId: "00000000-0000-4000-8000-000000000099",
          nativeReviewDecisionId: "00000000-0000-4000-8000-000000000098",
        }),
        execution: makeExecution(env.workspace, runId),
        runnerInstanceId: "runner-4",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: {
          PAPERCLIP_NATIVE_MCP_NAME: "assigned",
          PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
          PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
        },
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it("overlaps read-only plugin_task_describe with assigned_mcp on cold plugin task runs and emits backend_setup sub-spans", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      const recordedPhases: string[] = [];
      let describeEntered!: () => void;
      let assignedMcpEntered!: () => void;
      const describeStarted = new Promise<void>((resolve) => { describeEntered = resolve; });
      const assignedMcpStarted = new Promise<void>((resolve) => { assignedMcpEntered = resolve; });
      let overlapObserved = false;

      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockImplementation(async () => {
        assignedMcpEntered();
        await describeStarted;
        overlapObserved = true;
        return {
          definitions: () => [],
          has: () => false,
          execute: async () => ({ result: null }),
          close: () => {},
        };
      });

      const runnerTask = vi.fn(async (operation: unknown) => {
        const kind = (operation as { kind?: string }).kind;
        if (kind === "describe") {
          describeEntered();
          await assignedMcpStarted;
          return {
            kind: "description",
            taskId: "task-cold-1",
            runner: {
              version: "0.4.0",
              digest: `sha256:${"a".repeat(64)}`,
            },
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            warmTaskVersion: 1,
            configuredEnvironmentVersion: 1,
          };
        }
        throw new Error(`Unexpected pluginTask operation: ${String(kind)}`);
      });

      const runId = "10000000-0000-4000-8000-000000000005";
      const coldExecution = makeExecution(env.workspace, runId);
      coldExecution.session.normalizedSessionId = null;
      coldExecution.session.lifecyclePolicy = { mode: "per_turn", idleTimeoutMs: null };
      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: coldExecution,
        runnerInstanceId: "runner-5",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-cold-1",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: {
          PAPERCLIP_NATIVE_MCP_NAME: "assigned",
          PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
          PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
          OPENAI_API_KEY: "sk-test-not-a-real-key",
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-1",
          leaseId: "lease-1",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
          reusableLeaseConfigured: false,
          effectiveCapabilities: {
            reusableLeases: false,
            nativeSyncIn: false,
            nativeSyncOut: false,
            persistentProcessSessions: false,
            independentControlCommands: false,
            incrementalSessionOutput: false,
            concurrentSyncOperations: false,
            duplexCommandStream: false,
            runnerWebSocketIngress: true,
          },
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-cold-1" },
          runnerTask,
        } as never,
        timeController: async (phase, fn) => {
          recordedPhases.push(phase);
          return await fn();
        },
      });

      expect(overlapObserved).toBe(true);
      expect(runnerTask).toHaveBeenCalledTimes(1);
      expect(recordedPhases).toContain("assigned_mcp");
      expect(recordedPhases).toContain("review_run");
      expect(recordedPhases).toContain("plugin_task_describe");
      expect(recordedPhases).toContain("plugin_task_credentials");
      expect(recordedPhases).toContain("plugin_task_owner");
    } finally {
      env.restore();
    }
  });

  it("overlaps plugin_task_resumed_reset and plugin_task_describe across assigned_mcp and tool_authority without blocking tool_authority", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      const recordedPhases: string[] = [];
      const operations: string[] = [];
      let stopEntered!: () => void;
      let toolAuthorityEntered!: () => void;
      const stopStarted = new Promise<void>((resolve) => { stopEntered = resolve; });
      const toolAuthorityStarted = new Promise<void>((resolve) => { toolAuthorityEntered = resolve; });
      let overlapWithToolAuthority = false;

      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: () => {},
      });

      const runnerTask = vi.fn(async (operation: unknown) => {
        const kind = (operation as { kind?: string }).kind;
        operations.push(String(kind));
        if (kind === "stop") {
          stopEntered();
          await toolAuthorityStarted;
          overlapWithToolAuthority = true;
          return { kind: "accepted", taskId: "task-resumed-1" };
        }
        if (kind === "status") {
          return { kind: "status", taskId: "task-resumed-1", phase: "completed", executionStopped: true };
        }
        if (kind === "complete") {
          return { kind: "accepted", taskId: "task-resumed-1" };
        }
        if (kind === "describe") {
          return {
            kind: "description",
            taskId: "task-replacement-2",
            runner: {
              version: "0.4.0",
              digest: `sha256:${"a".repeat(64)}`,
            },
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            warmTaskVersion: 1,
            configuredEnvironmentVersion: 1,
          };
        }
        throw new Error(`Unexpected pluginTask operation: ${String(kind)}`);
      });

      const runId = "10000000-0000-4000-8000-000000000006";
      const resumedExecution = makeExecution(env.workspace, runId);
      resumedExecution.session.normalizedSessionId = null;
      resumedExecution.session.lifecyclePolicy = { mode: "per_turn", idleTimeoutMs: null };
      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: resumedExecution,
        runnerInstanceId: "runner-6",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-resumed-1",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: {
          PAPERCLIP_NATIVE_MCP_NAME: "assigned",
          PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
          PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
          OPENAI_API_KEY: "sk-test-not-a-real-key",
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-1",
          leaseId: "lease-1",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
          reusableLeaseConfigured: true,
          effectiveCapabilities: {
            reusableLeases: true,
            nativeSyncIn: false,
            nativeSyncOut: false,
            persistentProcessSessions: false,
            independentControlCommands: false,
            incrementalSessionOutput: false,
            concurrentSyncOperations: false,
            duplexCommandStream: false,
            runnerWebSocketIngress: true,
          },
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-resumed-1" },
          runnerTask,
        } as never,
        timeController: async (phase, fn) => {
          recordedPhases.push(phase);
          if (phase === "tool_authority") {
            await stopStarted;
            toolAuthorityEntered();
          }
          return await fn();
        },
      });

      expect(overlapWithToolAuthority).toBe(true);
      expect(operations).toEqual(["stop", "status", "complete", "describe"]);
      expect(recordedPhases).toContain("plugin_task_resumed_reset");
      expect(recordedPhases).toContain("plugin_task_describe");
      expect(recordedPhases).toContain("tool_authority");
      expect(recordedPhases).toContain("plugin_task_owner");
    } finally {
      env.restore();
    }
  });

  it("drains in-flight plugin_task_resumed_reset and halts follow-up RPCs when tool_authority fails", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      const operations: string[] = [];
      let stopEntered!: () => void;
      let releaseStop!: () => void;
      const stopStarted = new Promise<void>((resolve) => { stopEntered = resolve; });
      const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
      let stopSettled = false;

      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: () => {},
      });

      const runnerTask = vi.fn(async (operation: unknown) => {
        const kind = (operation as { kind?: string }).kind;
        operations.push(String(kind));
        if (kind === "stop") {
          stopEntered();
          await stopGate;
          stopSettled = true;
          return { kind: "accepted", taskId: "task-resumed-fail" };
        }
        throw new Error(`Unexpected pluginTask operation after startup failure: ${String(kind)}`);
      });

      const runId = "10000000-0000-4000-8000-000000000007";
      const resumedExecution = makeExecution(env.workspace, runId);
      resumedExecution.session.normalizedSessionId = null;
      resumedExecution.session.lifecyclePolicy = { mode: "per_turn", idleTimeoutMs: null };
      let backendRejected = false;
      const backendPromise = createRunnerdBackend({
        db: makeFakeDb(),
        execution: resumedExecution,
        runnerInstanceId: "runner-7",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-resumed-fail",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: {
          PAPERCLIP_NATIVE_MCP_NAME: "assigned",
          PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3100/mcp/gateways/gw_123",
          PAPERCLIP_NATIVE_MCP_TOKEN: "tok_123",
          OPENAI_API_KEY: "sk-test-not-a-real-key",
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-1",
          leaseId: "lease-1",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
          reusableLeaseConfigured: true,
          effectiveCapabilities: {
            reusableLeases: true,
            nativeSyncIn: false,
            nativeSyncOut: false,
            persistentProcessSessions: false,
            independentControlCommands: false,
            incrementalSessionOutput: false,
            concurrentSyncOperations: false,
            duplexCommandStream: false,
            runnerWebSocketIngress: true,
          },
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-resumed-fail" },
          runnerTask,
        } as never,
        timeController: async (phase, fn) => {
          if (phase === "tool_authority") {
            await stopStarted;
            throw new Error("tool_authority_boom");
          }
          return await fn();
        },
      }).catch((error) => {
        backendRejected = true;
        throw error;
      });

      await stopStarted;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(backendRejected).toBe(false);
      expect(stopSettled).toBe(false);

      releaseStop();
      await expect(backendPromise).rejects.toThrow("tool_authority_boom");
      expect(stopSettled).toBe(true);
      expect(operations).toEqual(["stop"]);
    } finally {
      env.restore();
    }
  });

  it("overlaps remote Codex runner_binary discovery concurrently with runner_env", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: async () => undefined,
      } as never);

      let arrived = 0;
      let releaseBarrier!: () => void;
      const overlapBarrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const markArrival = async () => {
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await Promise.race([
          overlapBarrier,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("expected runner_binary and runner_env to overlap concurrently")), 1_000),
          ),
        ]);
      };

      const remoteElfBinary = join(env.workspace, "paperclip-runnerd-linux-x64");
      const elfHeader = Buffer.alloc(64);
      elfHeader.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
      elfHeader.writeUInt16LE(2, 16);
      elfHeader.writeUInt16LE(0x3e, 18);
      await writeFile(remoteElfBinary, elfHeader);
      await chmod(remoteElfBinary, 0o755);

      const remoteRunner = {
        execute: vi.fn(async () => {
          await markArrival();
          return { exitCode: 0, stdout: "Linux\nx86_64\n", stderr: "", timedOut: false };
        }),
      };

      const backend = await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, "run-runner-bin-overlap"),
        runnerInstanceId: "runner-bin-overlap",
        runnerRemoteBinaryPath: remoteElfBinary,
        preResolvedWakeComments: { value: null },
        runnerEnvironment: { OPENAI_API_KEY: "sk-test-not-a-real-key" },
        prepareRunnerEnvironment: async () => {
          await markArrival();
          return { OPENAI_API_KEY: "sk-test-not-a-real-key" };
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-codex-bin",
          leaseId: "lease-codex-bin",
          remoteCwd: "/workspace/repo",
          runner: remoteRunner,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-codex-bin" },
        } as never,
      });

      expect(backend).toBeDefined();
      expect(arrived).toBe(2);
      expect(remoteRunner.execute).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it("drains in-flight remote Codex runner_binary before rejecting when runner_env fails", async () => {
    const env = await withTempStateAndWorkspace();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: async () => undefined,
      } as never);

      let probeEntered!: () => void;
      let releaseProbe!: () => void;
      const probeStarted = new Promise<void>((resolve) => { probeEntered = resolve; });
      const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      let probeSettled = false;

      const remoteRunner = {
        execute: vi.fn(async () => {
          probeEntered();
          await probeGate;
          probeSettled = true;
          return { exitCode: 0, stdout: "Linux\nx86_64\n", stderr: "", timedOut: false };
        }),
      };

      let backendRejected = false;
      const backendPromise = createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, "run-runner-bin-drain"),
        runnerInstanceId: "runner-bin-drain",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: { OPENAI_API_KEY: "sk-test-not-a-real-key" },
        prepareRunnerEnvironment: async () => {
          await probeStarted;
          throw new Error("runner_env_boom");
        },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-codex-bin-drain",
          leaseId: "lease-codex-bin-drain",
          remoteCwd: "/workspace/repo",
          runner: remoteRunner,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox-codex-bin-drain" },
        } as never,
      }).catch((error) => {
        backendRejected = true;
        throw error;
      });

      await probeStarted;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(backendRejected).toBe(false);
      expect(probeSettled).toBe(false);

      releaseProbe();
      await expect(backendPromise).rejects.toThrow("runner_env_boom");
      expect(probeSettled).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("consumes PrewarmPluginReadinessCache fail-closed on a resumed retained lease handoff and falls back on projectId mismatch", async () => {
    const env = await withTempStateAndWorkspace();
    defaultPrewarmPluginReadinessCache.clear();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: async () => undefined,
      } as never);

      const execution = makeExecution(env.workspace, "10000000-0000-4000-8000-000000000011");
      const skillDigest = computePrewarmSkillDigest([]);
      const description = {
        kind: "description" as const,
        taskId: "task-prewarm-ready-1",
        runner: { version: "0.4.0", digest: `sha256:${"a".repeat(64)}` },
        launchPreparationVersion: 1 as const,
        projectAuthCheckVersion: 1 as const,
        warmTaskVersion: 1 as const,
        releaseResumeVersion: 1 as const,
        configuredEnvironmentVersion: 1 as const,
      };
      defaultPrewarmPluginReadinessCache.set(
        {
          companyId: execution.binding.companyId,
          agentId: execution.binding.agentId,
          environmentId: "env-prewarm-ready",
          projectId: null,
          skillDigest,
          providerLeaseId: "task-prewarm-ready-1",
        },
        { description, isWorkerCurrent: () => true },
      );

      const runnerTask = vi.fn(async () => {
        throw new Error("should not call pluginTask describe on retained-lease readiness cache hit");
      });

      const backend = await createRunnerdBackend({
        db: makeFakeDb(),
        execution,
        runnerInstanceId: "runner-prewarm-hit",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-prewarm-hit",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: { OPENAI_API_KEY: "sk-test-not-a-real-key" },
        remoteWarmRecovery: {
          identity: {
            runnerInstanceId: "runner-prewarm-hit",
            environmentLeaseId: "lease-prewarm-ready",
            runId: "10000000-0000-4000-8000-000000000010",
            normalizedSessionId: "session-prewarm-1",
            turnId: "turn-1",
            itemId: "item-1",
          },
          releasedSource: {
            runnerInstanceId: "runner-prewarm-hit",
            environmentLeaseId: "lease-prewarm-ready",
            runId: "10000000-0000-4000-8000-000000000010",
            normalizedSessionId: "session-prewarm-1",
            turnId: "turn-1",
            itemId: "item-1",
          },
        } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-prewarm-ready",
          leaseId: "lease-prewarm-ready",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
          reusableLeaseConfigured: true,
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-prewarm-ready-1" },
          runnerTask,
        } as never,
      });

      expect(backend).toBeDefined();
      expect(runnerTask).not.toHaveBeenCalled();
      expect(defaultPrewarmPluginReadinessCache.size).toBe(0);

      // Mismatched projectId must fail closed and fall back to fresh describe RPC
      defaultPrewarmPluginReadinessCache.set(
        {
          companyId: execution.binding.companyId,
          agentId: execution.binding.agentId,
          environmentId: "env-prewarm-ready",
          projectId: "00000000-0000-4000-8000-000000000099",
          skillDigest,
          providerLeaseId: "task-prewarm-ready-2",
        },
        { description: { ...description, taskId: "task-prewarm-ready-2" }, isWorkerCurrent: () => true },
      );

      const fallbackRunnerTask = vi.fn(async (op: { kind?: string }) => {
        if (op.kind === "describe") return { ...description, taskId: "task-prewarm-ready-2" };
        throw new Error(`Unexpected op: ${String(op.kind)}`);
      });

      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, "10000000-0000-4000-8000-000000000012"),
        runnerInstanceId: "runner-prewarm-miss",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-prewarm-miss",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: { OPENAI_API_KEY: "sk-test-not-a-real-key" },
        remoteWarmRecovery: {
          identity: {
            runnerInstanceId: "runner-prewarm-miss",
            environmentLeaseId: "lease-prewarm-ready-2",
            runId: "10000000-0000-4000-8000-000000000010",
            normalizedSessionId: "session-prewarm-2",
            turnId: "turn-1",
            itemId: "item-1",
          },
          releasedSource: {
            runnerInstanceId: "runner-prewarm-miss",
            environmentLeaseId: "lease-prewarm-ready-2",
            runId: "10000000-0000-4000-8000-000000000010",
            normalizedSessionId: "session-prewarm-2",
            turnId: "turn-1",
            itemId: "item-1",
          },
        } as never,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-prewarm-ready",
          leaseId: "lease-prewarm-ready-2",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
          reusableLeaseConfigured: true,
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-prewarm-ready-2" },
          runnerTask: fallbackRunnerTask,
        } as never,
      });

      expect(fallbackRunnerTask).toHaveBeenCalledWith({ kind: "describe" });
    } finally {
      defaultPrewarmPluginReadinessCache.clear();
      env.restore();
    }
  });

  it("overlaps read-only plugin_task_describe with review_run DB query on fresh sandbox tasks", async () => {
    const env = await withTempStateAndWorkspace();
    defaultPrewarmPluginReadinessCache.clear();
    try {
      vi.spyOn(nativeControllerRecoveryModule, "resolveNativeControllerRecovery").mockResolvedValue({
        kind: "no_prior_execution",
      } as never);
      vi.spyOn(assignedMcpToolsModule, "createAssignedMcpTools").mockResolvedValue({
        definitions: () => [],
        has: () => false,
        execute: async () => ({ result: null }),
        close: async () => undefined,
      } as never);

      let describeEntered!: () => void;
      let releaseReview!: () => void;
      const describeStarted = new Promise<void>((resolve) => { describeEntered = resolve; });
      const reviewGate = new Promise<void>((resolve) => { releaseReview = resolve; });
      let describeStartedBeforeReviewResolved = false;

      const runnerTask = vi.fn(async (op: { kind?: string }) => {
        if (op.kind === "describe") {
          describeEntered();
          return {
            kind: "description",
            taskId: "task-overlap-review",
            runner: { version: "0.4.0", digest: `sha256:${"a".repeat(64)}` },
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            warmTaskVersion: 1,
            configuredEnvironmentVersion: 1,
          };
        }
        throw new Error(`Unexpected op: ${String(op.kind)}`);
      });

      await createRunnerdBackend({
        db: makeFakeDb(),
        execution: makeExecution(env.workspace, "10000000-0000-4000-8000-000000000013"),
        runnerInstanceId: "runner-overlap-review",
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-overlap-review",
        preResolvedWakeComments: { value: null },
        runnerEnvironment: { OPENAI_API_KEY: "sk-test-not-a-real-key" },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "plugin:paperclip-cloud.plugin-agent-computer:tasks",
          environmentId: "env-overlap-review",
          leaseId: "lease-overlap-review",
          remoteCwd: ".",
          runnerLifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
          reusableLeaseConfigured: true,
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "task-overlap-review" },
          runnerTask,
        } as never,
        timeController: async (phase, fn) => {
          if (phase === "review_run") {
            await describeStarted;
            describeStartedBeforeReviewResolved = true;
            releaseReview();
            await reviewGate;
          }
          return await fn();
        },
      });

      expect(describeStartedBeforeReviewResolved).toBe(true);
      expect(runnerTask).toHaveBeenCalledTimes(1);
    } finally {
      defaultPrewarmPluginReadinessCache.clear();
      env.restore();
    }
  });
});
