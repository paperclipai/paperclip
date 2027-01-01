import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import {
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import { buildPluginTaskOperationError, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE } from "../plugin-task-error.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import * as remoteWarmRecoveryRuntime from "./remote-warm-session-recovery.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
  nativeProviderRecoveryEvidence,
  nativeSessionFailureDisposition,
  nativeSessionFailureSourceCode,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";

const mockBackendState = vi.hoisted(() => ({
  createBackend: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    createNativeSessionBackend: (...args: unknown[]) => mockBackendState.createBackend(...args),
    executeNativeSession: (...args: unknown[]) => mockBackendState.execute(...args),
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closeIdleWarmNativeSessionsForRestart();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createCodexExecution(cwd: string, runId: string, scopeSuffix = "default"): NativeExecutionInput {
  return buildNativeExecutionInput({
    companyId: "company-continuation",
    runId,
    agentId: `agent-cont-${scopeSuffix}`,
    issue: {
      id: `issue-cont-${scopeSuffix}`,
      identifier: "CONT-1",
      title: "Continue multi-turn native session",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the follow-up turn",
    workspace: {
      id: `workspace-cont-${scopeSuffix}`,
      cwd,
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: `session-cont-${scopeSuffix}`,
    provider: "codex",
    model: null,
    completionContract: {
      id: "contract-cont",
      sha256: `sha256:${"c".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Continue multi-turn native session",
        criteria: [{ id: "objective", requirement: "Complete follow-up turn" }],
      },
    },
    runtimeContext: {
      ...nativeRuntimeContextFixture(),
      instructions: {
        ...nativeRuntimeContextFixture().instructions,
        bundle: {
          ...nativeRuntimeContextFixture().instructions.bundle,
          rootPath: join(cwd, "instructions"),
        },
      },
    },
    lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
  });
}

describe("Bug A: pre-turn plugin_task_operation_unavailable on multi-turn continuation checkpoints", () => {
  function makeContinuationRecoveryDb(options: {
    runId?: string;
    runnerProfileJson?: Record<string, unknown>;
    resultJson?: Record<string, unknown>;
    durableEventTypes?: string[];
  }) {
    const runId = options.runId ?? "run-turn-2";
    return {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () =>
              table === heartbeatRuns
                ? [
                    {
                      id: runId,
                      companyId: "company-1",
                      nativeIssueId: "issue-1",
                      nativeSessionId: "session-1",
                      runnerInstanceId: "runner-1",
                      createdAt: new Date("2026-12-10T10:00:00.000Z"),
                      runnerProfileJson: options.runnerProfileJson ?? {},
                      pluginTaskError: options.resultJson?.pluginTaskError,
                    },
                  ]
                : table === heartbeatRunEvents
                  ? (options.durableEventTypes ?? []).map((eventType) => ({ eventType }))
                  : [],
          }),
        }),
      }),
    } as unknown as Db;
  }

  it("grants bootstrap_retry for retryable prepare failures on Turn 2+ continuation checkpoints with zero current-run turn activity", async () => {
    const retryablePrepareError = {
      operation: "prepare" as const,
      cause: "worker_timeout" as const,
      retryable: true,
      rpcErrorCode: "worker_error" as const,
    };

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: {
            sessionCheckpoint: {
              backendKind: "runner",
              driverKind: "codex_app_server",
              sessionId: "codex-thread-1",
              providerSessionId: "codex-thread-1",
              identity: {
                companyId: "company-1",
                agentId: "agent-1",
                issueId: "issue-1",
                runId: "run-turn-2",
                sessionId: "session-1",
              },
              cursor: null,
              activeTurnId: null,
              semanticResult: null,
              terminal: null,
              terminalTurns: [],
              pendingRuntimeRequests: [],
            },
          },
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: retryablePrepareError,
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });

    await expect(
      nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: {
            sessionCheckpoint: {
              backendKind: "runner",
              driverKind: "codex_app_server",
              sessionId: "codex-thread-1",
              providerSessionId: "codex-thread-1",
              identity: {
                companyId: "company-1",
                agentId: "agent-1",
                issueId: "issue-1",
                runId: "run-turn-1",
                sessionId: "session-1",
              },
              cursor: "18",
              activeTurnId: null,
              semanticResult: { summary: "Turn 1 done", reportedWorkDisposition: "yielded" },
              terminal: {
                schema: "paperclip.prp.terminal.v1",
                turnTerminalState: "completed",
                runTerminalState: "succeeded",
                reportedWorkDisposition: "yielded",
              },
              terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: '{"terminalState":"completed"}' }],
              pendingRuntimeRequests: [],
            },
          },
          resultJson: { pluginTaskError: retryablePrepareError },
        }),
        runId: "run-turn-2",
        metadataOnly: true,
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
      }),
    ).resolves.toEqual({
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    });
  });

  it("keeps ambiguous_state for submit operations, non-retryable prepare, durable provider/turn events, or an active/own turn in sessionCheckpoint", async () => {
    const baseCheckpoint = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "codex-thread-1",
      providerSessionId: "codex-thread-1",
      identity: {
        companyId: "company-1",
        agentId: "agent-1",
        issueId: "issue-1",
        runId: "run-turn-2",
        sessionId: "session-1",
      },
      cursor: "18",
      activeTurnId: null,
      semanticResult: null,
      terminal: null,
      terminalTurns: [{ turnId: "turn-run-turn-1", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const retryablePrepareError = {
      operation: "prepare" as const,
      cause: "worker_timeout" as const,
      retryable: true,
      rpcErrorCode: "worker_error" as const,
    };

    for (const negative of [
      {
        label: "operation === submit",
        pluginTaskError: {
          operation: "submit" as const,
          cause: "worker_timeout" as const,
          retryable: true,
          rpcErrorCode: "worker_error" as const,
        },
        checkpoint: baseCheckpoint,
        events: [] as string[],
      },
      {
        label: "prepare with retryable: false",
        pluginTaskError: {
          operation: "prepare" as const,
          cause: "invalid_request" as const,
          retryable: false,
          rpcErrorCode: "worker_error" as const,
        },
        checkpoint: baseCheckpoint,
        events: [] as string[],
      },
      {
        label: "durable turn.started event exists for current run",
        pluginTaskError: retryablePrepareError,
        checkpoint: baseCheckpoint,
        events: ["turn.started"],
      },
      {
        label: "durable turn.submitted event exists for current run",
        pluginTaskError: retryablePrepareError,
        checkpoint: baseCheckpoint,
        events: ["turn.submitted"],
      },
      {
        label: "activeTurnId is present in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, activeTurnId: "turn-in-flight" },
        events: [] as string[],
      },
      {
        label: "awaitingProviderTurn is true in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, awaitingProviderTurn: true },
        events: [] as string[],
      },
      {
        label: "pendingRuntimeRequests is non-empty in sessionCheckpoint",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, pendingRuntimeRequests: [{ id: "req-1" }] },
        events: [] as string[],
      },
      {
        label: "terminalTurns already records a turn for current runId",
        pluginTaskError: retryablePrepareError,
        checkpoint: {
          ...baseCheckpoint,
          terminalTurns: [
            { turnId: "turn-run-turn-1", fingerprint: "{}" },
            { turnId: "turn-run-turn-2", fingerprint: "{}" },
          ],
        },
        events: [] as string[],
      },
      {
        label: "current run already recorded its own semanticResult",
        pluginTaskError: retryablePrepareError,
        checkpoint: { ...baseCheckpoint, semanticResult: { summary: "already done" } },
        events: [] as string[],
      },
    ]) {
      const evidence = await nativeProviderRecoveryEvidence({
        db: makeContinuationRecoveryDb({
          runId: "run-turn-2",
          runnerProfileJson: { sessionCheckpoint: negative.checkpoint },
          durableEventTypes: negative.events,
        }),
        runId: "run-turn-2",
        executionTargetKind: "remote",
        sourceFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        pluginTaskError: negative.pluginTaskError,
      });
      expect(evidence.recoveryMode, negative.label).toBe("ambiguous_state");
    }

    const now = new Date("2026-12-10T10:00:00.000Z");
    expect(nativeSessionFailureDisposition(1, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toMatchObject({
      phase: "retryable_failure",
    });
    expect(nativeSessionFailureDisposition(2, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toMatchObject({
      phase: "retryable_failure",
    });
    expect(nativeSessionFailureDisposition(3, now, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE)).toEqual({
      phase: "terminal_failure",
      failureCode: "native_session_retry_exhausted",
      nextAttemptAt: null,
    });
  });

  it("settles remote plugin-sandbox Turn 2 prepare failure as retryable bootstrap_retry instead of immediate terminal ambiguous_state", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-turn2-prepare-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    const authHome = join(root, "auth");
    await mkdir(authHome, { recursive: true });
    await writeFile(join(authHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), {
      mode: 0o600,
    });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({
      kind: "no_prior_execution",
    });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("codex-task-1");

    const current = createCodexExecution(root, "run-turn-2-exec", "prepare-retry");
    const finalizationUpdates: Record<string, unknown>[] = [];
    const coordinator = {
      runId: current.binding.runId,
      companyId: current.binding.companyId,
      issueId: current.binding.issueId,
      attempt: 0,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      resultId: null,
      controllerBootId: null,
      controllerGeneration: 0,
      failureDetail: null,
      recoveryHistory: [],
    };
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const carriedCheckpoint = {
      backendKind: "runner",
      driverKind: "codex_app_server",
      sessionId: "codex-thread-1",
      providerSessionId: "codex-thread-1",
      identity: {
        companyId: current.binding.companyId,
        agentId: current.binding.agentId,
        issueId: current.binding.issueId,
        runId: current.binding.runId,
        sessionId: current.session.normalizedSessionId,
      },
      cursor: "9",
      activeTurnId: null,
      semanticResult: null,
      terminal: null,
      terminalTurns: [{ turnId: "turn-prior", fingerprint: "{}" }],
      pendingRuntimeRequests: [],
    };
    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([coordinator]);
          if (table === heartbeatRunEvents) return makeChain([]);
          if (table === heartbeatRuns) {
            if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) {
              return makeChain([]);
            }
            return makeChain([
              {
                id: current.binding.runId,
                runId: current.binding.runId,
                companyId: current.binding.companyId,
                agentId: current.binding.agentId,
                nativeIssueId: current.binding.issueId,
                nativeSessionId: current.session.normalizedSessionId,
                runnerInstanceId: "runner-turn-2",
                completionContractId: current.completionContract.id,
                completionContractSha256: current.completionContract.sha256,
                agentStatus: "active",
                assigneeAgentId: current.binding.agentId,
                issueAssigneeAgentId: current.binding.agentId,
                issueExecutionRunId: current.binding.runId,
                runtimeMode: "native",
                status: "running",
                resultJson: {},
                runnerProfileJson: { sessionCheckpoint: carriedCheckpoint },
                contextSnapshot: null,
                createdAt: new Date("2026-12-10T10:00:00.000Z"),
              },
            ]);
          }
          if (table === issues) {
            return makeChain([
              {
                id: current.binding.issueId,
                companyId: current.binding.companyId,
                assigneeAgentId: current.binding.agentId,
                status: "in_progress",
                executionRunId: current.binding.runId,
                checkoutRunId: null,
              },
            ]);
          }
          if (table === environmentLeases) {
            return makeChain([
              {
                id: "lease-turn-2",
                provider: "remote",
                providerLeaseId: "codex-task-turn-2",
                metadata: {},
              },
            ]);
          }
          return makeChain([]);
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => {
          if (table === nativeRunFinalizations) finalizationUpdates.push(values);
          return {
            where: () =>
              Object.assign(Promise.resolve([]), {
                returning: async () => [{ runId: current.binding.runId, id: current.binding.runId, resultId: null }],
              }),
          };
        },
      }),
      insert: () => ({
        values: (values: unknown) => {
          const chain: Record<string, unknown> = {
            onConflictDoNothing: () => chain,
            onConflictDoUpdate: () => chain,
            returning: async () => [values],
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve([values]).then(resolve, reject),
          };
          return chain;
        },
      }),
      execute: async () => [],
    } as unknown as Db;

    const prepareErr = buildPluginTaskOperationError(
      "prepare",
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "worker request timed out",
      }),
    );
    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });
    mockBackendState.execute.mockRejectedValueOnce(prepareErr);

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "codex-task-turn-2",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      return { kind: "status", taskId: "codex-task-turn-2", phase: "completed", executionStopped: true };
    });

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-turn-2",
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialHome: authHome,
        managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
        managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
        runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-sandbox",
          remoteCwd: "/workspace",
          leaseId: "lease-turn-2",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "codex-task-turn-2" },
          runnerTask: runnerTask as never,
        } as never,
        db,
        execution: current,
      }),
    ).rejects.toThrow();

    const settled = finalizationUpdates.find(
      (entry) => entry.phase === "retryable_failure" || entry.phase === "terminal_failure",
    );
    expect(settled).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
      failureDetail: expect.objectContaining({
        originalFailureCode: PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
        recoveryMode: "bootstrap_retry",
        recoverable: true,
      }),
    });
    expect(settled?.nextAttemptAt).toBeInstanceOf(Date);
  });
});

describe("Bug C: nativeSessionFailureSourceCode deterministic auth/config and Codex provider crash/timeout codes", () => {
  const now = new Date("2026-12-10T10:00:00.000Z");

  it("maps checkProjectAuth conflict with selected managed account to permanent configuration_incomplete", () => {
    for (const message of [
      "Plugin Runner project authentication conflicts with the selected managed account",
      "native_session_recovery_failed: Error: Plugin Runner project authentication conflicts with the selected managed account",
    ]) {
      const code = nativeSessionFailureSourceCode(new Error(message));
      expect(code, message).toBe("configuration_incomplete");
      expect(nativeSessionFailureDisposition(1, now, code)).toEqual({
        phase: "terminal_failure",
        failureCode: "configuration_incomplete",
        nextAttemptAt: null,
      });
    }
  });

  it("maps deterministic run.prepare credential seed rejections to permanent provider_auth_failed", () => {
    for (const status of ["failed", "rejected"] as const) {
      for (const seedKind of ["Google", "OpenAI", "Anthropic"]) {
        const message = `PRP command run.prepare ${status}: {"commandId":"cmd-1","commandType":"run.prepare","result":{"code":"invalid_request","message":"credential observer invalid ${seedKind} credential seed"},"status":"failed"}`;
        const code = nativeSessionFailureSourceCode(new Error(message));
        expect(code, message).toBe("provider_auth_failed");
        expect(nativeSessionFailureDisposition(1, now, code)).toEqual({
          phase: "terminal_failure",
          failureCode: "provider_auth_failed",
          nextAttemptAt: null,
        });
      }
    }

    // Indeterminate run.prepare or unrelated run.prepare failures remain generic interruptions.
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          'PRP command run.prepare indeterminate: {"commandType":"run.prepare","result":{"code":"invalid_request","message":"credential observer invalid Google credential seed"},"status":"failed"}',
        ),
      ),
    ).toBe("native_session_interrupted");
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          'PRP command run.prepare failed: {"commandType":"run.prepare","result":{"code":"command_execution_failed","message":"transient filesystem error"},"status":"failed"}',
        ),
      ),
    ).toBe("native_session_interrupted");
  });

  it("maps Codex turn.start process exit and broken pipe failures to provider_process_exited and provider_transport_failed", () => {
    const turnStartProcessExited = new Error(
      'PRP command turn.start failed: {"commandId":"cmd-turn-1","commandType":"turn.start","result":{"code":"invalid_request","message":"Codex turn/start failed: Codex turn/start process exited before responding (exitCode=None, signal=Some(9))"},"status":"failed"}',
    );
    expect(nativeSessionFailureSourceCode(turnStartProcessExited)).toBe("provider_process_exited");

    const turnStartBrokenPipe = new Error(
      'PRP command turn.start failed: {"commandId":"cmd-turn-2","commandType":"turn.start","result":{"code":"invalid_request","message":"Codex turn/start failed: command serialization failed: Broken pipe (os error 32)"},"status":"failed"}',
    );
    expect(nativeSessionFailureSourceCode(turnStartBrokenPipe)).toBe("provider_transport_failed");
  });

  it("unwraps leading native_runner_process_exited caused by Codex provider startup/resume timeouts and exits while preserving genuine runnerd crashes", () => {
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "native_runner_process_exited: runnerd exited unexpectedly with code 1: failed to start Codex provider: Codex initialize response timed out",
        ),
      ),
    ).toBe("provider_initialize_timeout");

    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "native_runner_process_exited: runnerd exited unexpectedly with code 1: failed to resume Codex provider: Codex initialize response timed out",
        ),
      ),
    ).toBe("provider_initialize_timeout");

    for (const method of ["thread/read", "thread/resume"] as const) {
      expect(
        nativeSessionFailureSourceCode(
          new Error(
            `native_runner_process_exited: runnerd exited unexpectedly with code 1: failed to resume Codex provider: Codex ${method} response timed out`,
          ),
        ),
        method,
      ).toBe("provider_request_timeout");
    }

    for (const [verb, method] of [
      ["start", "initialize"],
      ["resume", "thread/read"],
      ["resume", "thread/resume"],
    ] as const) {
      expect(
        nativeSessionFailureSourceCode(
          new Error(
            `native_runner_process_exited: runnerd exited unexpectedly with code 1: failed to ${verb} Codex provider: Codex ${method} process exited before responding (exitCode=None, signal=Some(9))`,
          ),
        ),
        `${verb}:${method}`,
      ).toBe("provider_process_exited");
    }

    // Sibling safety checks: genuine runnerd exits and unconfirmed terminations keep their contracts.
    expect(
      nativeSessionFailureSourceCode(
        new Error("native_runner_process_exited: runnerd exited unexpectedly with code 1"),
      ),
    ).toBe("native_runner_process_exited");
    expect(
      nativeSessionFailureSourceCode(
        new Error("native_runner_process_exited: runnerd exited unexpectedly with code 137"),
      ),
    ).toBe("native_runner_process_exited");
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "native_adopted_runner_exited: runner exited before PRP authentication: diagnostics=runner stopped after an error: Codex provider failed: stream closed",
        ),
      ),
    ).toBe("native_runner_process_exited");
    expect(
      nativeSessionFailureSourceCode(
        new Error(
          "runner_process_termination_unconfirmed: native_runner_process_exited: failed to start Codex provider: Codex initialize response timed out",
        ),
      ),
    ).toBe("native_session_interrupted");
  });

  it("restores pre-recovery control-plane-state.json bytes in continueAfterUnavailableReuse when released recovery rotates to a replacement task", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-unavailable-reuse-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    const authHome = join(root, "auth");
    await mkdir(authHome, { recursive: true });
    await writeFile(join(authHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), {
      mode: 0o600,
    });

    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({
      kind: "no_prior_execution",
    });
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("codex-task-1");

    const previous = createCodexExecution(root, "run-reuse-1", "unavailable-reuse");
    const current = createCodexExecution(root, "run-reuse-2", "unavailable-reuse");
    const sessionId = previous.session.normalizedSessionId ?? "session-unavailable-reuse";
    const durableIdentity = {
      companyId: previous.binding.companyId,
      agentId: previous.binding.agentId,
      issueId: previous.binding.issueId,
      runId: previous.binding.runId,
      sessionId,
      normalizedSessionId: sessionId,
      executionWorkspaceId: previous.binding.executionWorkspaceId,
      runnerInstanceId: "runner-unavailable-reuse",
      environmentLeaseId: "lease-prior-reuse",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const durableRoot = scopedRunnerdStateRoot(current);
    const controlPlanePath = join(durableRoot, "control-plane", "control-plane-state.json");
    await mkdir(join(durableRoot, "control-plane"), { recursive: true });
    await mkdir(join(durableRoot, "runner"), { recursive: true });
    const originalControlPlaneJson = JSON.stringify({
      schema: "paperclip.runner.durable.control-plane-state.v1",
      identity: durableIdentity,
      tickets: {},
      commands: [{ status: "completed" }],
      committedEvents: [{ eventType: "run.terminal", envelope: durableIdentity }],
    });
    await writeFile(controlPlanePath, originalControlPlaneJson, "utf8");
    await writeFile(
      join(durableRoot, "runner", "runner-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.state.v1",
        ...durableIdentity,
        lifecycle: "ready",
      }),
      "utf8",
    );
    const releasedIdentity = {
      runId: previous.binding.runId,
      normalizedSessionId: sessionId,
      runnerInstanceId: "runner-unavailable-reuse",
      environmentLeaseId: "lease-prior-reuse",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const checkpoint = {
      identity: {
        runId: previous.binding.runId,
        companyId: previous.binding.companyId,
        issueId: previous.binding.issueId,
        agentId: previous.binding.agentId,
        sessionId,
      },
      driverKind: "codex_app_server" as const,
      providerSessionId: "codex-thread-reuse",
      activeTurnId: null,
      pendingRuntimeRequests: [],
    };
    vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery").mockResolvedValue({
      identity: releasedIdentity,
      checkpoint: checkpoint as never,
      previousExecution: previous,
      reuseProcess: true,
      releasedSource: releasedIdentity,
      releasedSourceRunner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
      remote: { providerLeaseId: "codex-task-1", remoteCwd: "/workspace" },
      revalidate: async () => undefined,
    });

    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
      ...createOwner(ownerInput),
      retiredBeforeClaim: () => true,
      rebind: vi.fn(),
    }));

    let describeCount = 0;
    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        describeCount += 1;
        return {
          kind: "description",
          taskId: describeCount >= 2 ? "codex-task-2" : "codex-task-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          executionContextVersion: 1 as const,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      if (op.kind === "status") {
        return {
          kind: "status",
          taskId: "codex-task-1",
          phase: "completed",
          executionStopped: true,
          sessionStateAvailable: true,
        };
      }
      if (op.kind === "read_state") {
        return { kind: "state", taskId: "codex-task-1", state: null };
      }
      return { kind: "accepted", taskId: "codex-task-2" };
    });

    let bytesObservedDuringReplacementCreate = "";
    let createBackendCalls = 0;
    mockBackendState.createBackend.mockImplementation(() => {
      createBackendCalls += 1;
      if (createBackendCalls === 1) {
        return {
          kind: "codex_local",
          recoverSession: async () => {
            // Simulate recoverSession issuing & flushing a bootstrap ticket before resume returns unavailable.
            await writeFile(
              controlPlanePath,
              JSON.stringify({
                ...JSON.parse(originalControlPlaneJson),
                tickets: { "stale-ticket": { usedAt: null } },
              }),
              "utf8",
            );
            throw new Error("native_runner_reuse_unavailable");
          },
        };
      }
      return {
        kind: "codex_local",
      };
    });

    mockBackendState.execute.mockImplementation(async (options: { input: NativeExecutionInput; onSession?: (s: unknown) => Promise<void> }) => {
      bytesObservedDuringReplacementCreate = await readFile(controlPlanePath, "utf8");
      const identity = {
        companyId: options.input.binding.companyId,
        agentId: options.input.binding.agentId,
        issueId: options.input.binding.issueId,
        runId: options.input.binding.runId,
        sessionId: options.input.session.normalizedSessionId,
        normalizedSessionId: options.input.session.normalizedSessionId,
        executionWorkspaceId: options.input.binding.executionWorkspaceId,
        runnerInstanceId: "runner-unavailable-reuse",
        environmentLeaseId: "lease-reuse",
      };
      await writeFile(
        controlPlanePath,
        JSON.stringify({
          schema: "paperclip.runner.durable.control-plane-state.v1",
          identity,
          commands: [{ status: "completed" }],
          committedEvents: [{ eventType: "run.terminal", envelope: identity }],
        }),
        "utf8",
      );
      await options.onSession?.({ close: async () => undefined, release: async () => undefined });
      return {
        result: { summary: "done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: `turn-${options.input.binding.runId}`,
        normalizedSessionId: options.input.session.normalizedSessionId,
        providerSessionId: "codex-thread-reuse",
        driverKind: "codex_app_server",
        driverVersion: "1",
        nativeEventCount: 1,
        highestContiguousSourceSeq: 1,
        usage: null,
      };
    });

    const coordinator = {
      runId: current.binding.runId,
      companyId: current.binding.companyId,
      issueId: current.binding.issueId,
      attempt: 0,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      resultId: null,
      controllerBootId: null,
      controllerGeneration: 0,
      failureDetail: null,
    };
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain, innerJoin: () => chain, leftJoin: () => chain,
        orderBy: () => chain, for: () => chain, limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([coordinator]);
          if (table === heartbeatRuns) {
            if (fields?.status === heartbeatRuns.status && fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson && !fields?.nativeIssueId) {
              return makeChain([{ status: "succeeded", runnerProfileJson: { nativeExecutionInput: previous } }]);
            }
            if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) return makeChain([]);
            return makeChain([{
              id: current.binding.runId, runId: current.binding.runId, companyId: current.binding.companyId,
              agentId: current.binding.agentId, nativeIssueId: current.binding.issueId,
              nativeSessionId: current.session.normalizedSessionId, runnerInstanceId: "runner-unavailable-reuse",
              completionContractId: current.completionContract.id, completionContractSha256: current.completionContract.sha256,
              agentStatus: "active", assigneeAgentId: current.binding.agentId, issueAssigneeAgentId: current.binding.agentId,
              issueExecutionRunId: current.binding.runId, runtimeMode: "native", status: "running",
              resultJson: {}, runnerProfileJson: {}, contextSnapshot: null,
            }]);
          }
          if (table === issues) {
            return makeChain([{
              id: current.binding.issueId, companyId: current.binding.companyId,
              assigneeAgentId: current.binding.agentId, status: "in_progress",
              executionRunId: current.binding.runId, checkoutRunId: null,
            }]);
          }
          if (table === environmentLeases) {
            return makeChain([{
              id: "lease-reuse", provider: "remote",
              providerLeaseId: describeCount >= 2 ? "codex-task-2" : "codex-task-1", metadata: {},
            }]);
          }
          return makeChain([]);
        },
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve([]), {
            returning: async () => [{ runId: current.binding.runId, id: current.binding.runId }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          const chain: Record<string, unknown> = {
            onConflictDoNothing: () => chain, onConflictDoUpdate: () => chain,
            returning: async () => [values],
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve([values]).then(resolve, reject),
          };
          return chain;
        },
      }),
      execute: async () => [],
    } as unknown as Db;

    await expect(
      executePaperclipNativeSession({
        runnerInstanceId: "runner-unavailable-reuse",
        useRunnerd: true,
        runnerIngressAuthorized: true,
        managedAiCredentialHome: authHome,
        managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
        managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
        runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-sandbox",
          remoteCwd: "/workspace",
          leaseId: "lease-reuse",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "codex-task-1" },
          runnerTask: runnerTask as never,
        } as never,
        db,
        execution: current,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(createBackendCalls).toBe(2);
    expect(bytesObservedDuringReplacementCreate).toBe(originalControlPlaneJson);
  });
});
