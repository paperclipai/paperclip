import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import * as runtimeApi from "../../runtime-api.js";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import * as remoteWarmRecoveryRuntime from "./remote-warm-session-recovery.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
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
    companyId: "company-failure-codes",
    runId,
    agentId: `agent-fc-${scopeSuffix}`,
    issue: {
      id: `issue-fc-${scopeSuffix}`,
      identifier: "FC-1",
      title: "Verify failure codes and control-plane snapshot restore",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the follow-up turn",
    workspace: {
      id: `workspace-fc-${scopeSuffix}`,
      cwd,
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: `session-fc-${scopeSuffix}`,
    provider: "codex",
    model: null,
    completionContract: {
      id: "contract-fc",
      sha256: `sha256:${"d".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Verify failure codes and control-plane snapshot restore",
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

function makeReuseExecutionDb(
  current: NativeExecutionInput,
  previous: NativeExecutionInput,
  getProviderLeaseId: () => string,
): Db {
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
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === nativeRunFinalizations) return makeChain([coordinator]);
        if (table === heartbeatRuns) {
          if (
            fields?.status === heartbeatRuns.status &&
            fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson &&
            !fields?.nativeIssueId
          ) {
            return makeChain([{ status: "succeeded", runnerProfileJson: { nativeExecutionInput: previous } }]);
          }
          if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) return makeChain([]);
          return makeChain([
            {
              id: current.binding.runId,
              runId: current.binding.runId,
              companyId: current.binding.companyId,
              agentId: current.binding.agentId,
              nativeIssueId: current.binding.issueId,
              nativeSessionId: current.session.normalizedSessionId,
              runnerInstanceId: "runner-unavailable-reuse",
              completionContractId: current.completionContract.id,
              completionContractSha256: current.completionContract.sha256,
              agentStatus: "active",
              assigneeAgentId: current.binding.agentId,
              issueAssigneeAgentId: current.binding.agentId,
              issueExecutionRunId: current.binding.runId,
              runtimeMode: "native",
              status: "running",
              resultJson: {},
              runnerProfileJson: {},
              contextSnapshot: null,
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
              id: "lease-reuse",
              provider: "remote",
              providerLeaseId: getProviderLeaseId(),
              metadata: {},
            },
          ]);
        }
        return makeChain([]);
      },
    }),
    update: () => ({
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve([]), {
            returning: async () => [{ runId: current.binding.runId, id: current.binding.runId }],
          }),
      }),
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
  return db;
}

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
      return { kind: "codex_local" };
    });

    mockBackendState.execute.mockImplementation(
      async (options: { input: NativeExecutionInput; onSession?: (s: unknown) => Promise<void> }) => {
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
      },
    );

    const db = makeReuseExecutionDb(current, previous, () =>
      describeCount >= 2 ? "codex-task-2" : "codex-task-1",
    );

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

  it("restores pre-attach control-plane-state.json bytes when an in-memory warm session hits native_runner_reuse_unavailable and rotates to a replacement task", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-warm-attach-restore-"));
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
    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
      ...createOwner(ownerInput),
      retiredBeforeClaim: () => true,
      rebind: vi.fn(),
    }));

    const first = createCodexExecution(root, "run-warm-1", "inmem-reuse");
    const second = createCodexExecution(root, "run-warm-2", "inmem-reuse");
    const durableRoot = scopedRunnerdStateRoot(first);
    const controlPlanePath = join(durableRoot, "control-plane", "control-plane-state.json");

    mockBackendState.createBackend.mockReturnValue({ kind: "codex_local" });

    let turn1ControlPlaneJson = "";
    let bytesObservedOnReplacementExecute = "";
    let activeTaskId = "codex-task-1";
    let secondAttemptCount = 0;

    mockBackendState.execute.mockImplementation(
      async (options: {
        input: NativeExecutionInput;
        existingSession?: unknown;
        onSession?: (s: unknown) => Promise<void>;
      }) => {
        if (options.input.binding.runId === first.binding.runId) {
          await mkdir(join(durableRoot, "control-plane"), { recursive: true });
          await mkdir(join(durableRoot, "runner"), { recursive: true });
          const identity = {
            companyId: first.binding.companyId,
            agentId: first.binding.agentId,
            issueId: first.binding.issueId,
            runId: first.binding.runId,
            sessionId: first.session.normalizedSessionId,
            normalizedSessionId: first.session.normalizedSessionId,
            executionWorkspaceId: first.binding.executionWorkspaceId,
            runnerInstanceId: "runner-unavailable-reuse",
            environmentLeaseId: "lease-reuse",
          };
          turn1ControlPlaneJson = JSON.stringify({
            schema: "paperclip.runner.durable.control-plane-state.v1",
            identity,
            commands: [{ status: "completed" }],
            committedEvents: [{ eventType: "run.terminal", envelope: identity }],
          });
          await writeFile(controlPlanePath, turn1ControlPlaneJson, "utf8");
          await writeFile(
            join(durableRoot, "runner", "runner-state.json"),
            JSON.stringify({
              schema: "paperclip.runner.durable.state.v1",
              ...identity,
              lifecycle: "ready",
            }),
            "utf8",
          );
          await options.onSession?.({ close: async () => undefined });
          return {
            result: { summary: "turn 1 done" },
            terminal: { runTerminalState: "succeeded" },
            turnId: `turn-${first.binding.runId}`,
            normalizedSessionId: first.session.normalizedSessionId,
            providerSessionId: "codex-thread-inmem",
            driverKind: "codex_app_server",
            driverVersion: "1",
            nativeEventCount: 1,
            highestContiguousSourceSeq: 1,
            usage: null,
          };
        }

        secondAttemptCount += 1;
        if (secondAttemptCount === 1) {
          expect(options.existingSession).toBeDefined();
          await writeFile(
            controlPlanePath,
            JSON.stringify({
              ...JSON.parse(turn1ControlPlaneJson),
              stagedAttachment: { targetRunId: second.binding.runId },
            }),
            "utf8",
          );
          activeTaskId = "codex-task-2";
          throw new Error("native_runner_reuse_unavailable");
        }

        expect(options.existingSession).toBeUndefined();
        bytesObservedOnReplacementExecute = await readFile(controlPlanePath, "utf8");
        const identity = {
          companyId: second.binding.companyId,
          agentId: second.binding.agentId,
          issueId: second.binding.issueId,
          runId: second.binding.runId,
          sessionId: second.session.normalizedSessionId,
          normalizedSessionId: second.session.normalizedSessionId,
          executionWorkspaceId: second.binding.executionWorkspaceId,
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
        await options.onSession?.({ close: async () => undefined });
        return {
          result: { summary: "turn 2 done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: `turn-${second.binding.runId}`,
          normalizedSessionId: second.session.normalizedSessionId,
          providerSessionId: "codex-thread-inmem",
          driverKind: "codex_app_server",
          driverVersion: "1",
          nativeEventCount: 1,
          highestContiguousSourceSeq: 1,
          usage: null,
        };
      },
    );

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: activeTaskId,
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          executionContextVersion: 1 as const,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      if (op.kind === "status") {
        return { kind: "status", taskId: activeTaskId, phase: "completed", executionStopped: true };
      }
      return { kind: "accepted", taskId: activeTaskId };
    });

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
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "codex-task-1" },
          runnerTask: runnerTask as never,
        } as never,
        db: makeReuseExecutionDb(first, first, () => activeTaskId),
        execution: first,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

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
        db: makeReuseExecutionDb(second, first, () => activeTaskId),
        execution: second,
      }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(secondAttemptCount).toBe(2);
    expect(bytesObservedOnReplacementExecute).toBe(turn1ControlPlaneJson);
  });
});
