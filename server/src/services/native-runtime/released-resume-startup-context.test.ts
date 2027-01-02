import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import * as controllerRecovery from "./native-controller-recovery.js";
import * as nativeLeaseRenewal from "./native-execution-lease.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import * as remoteWarmRecoveryRuntime from "./remote-warm-session-recovery.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import {
  closeIdleWarmNativeSessionsForRestart,
  executePaperclipNativeSession,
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

function createLeaseDb(execution: NativeExecutionInput, previous?: NativeExecutionInput): Db {
  const coordinator = {
    runId: execution.binding.runId,
    companyId: execution.binding.companyId,
    issueId: execution.binding.issueId,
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
            previous &&
            fields?.status === heartbeatRuns.status &&
            fields?.runnerProfileJson === heartbeatRuns.runnerProfileJson &&
            !fields?.nativeIssueId
          ) {
            return makeChain([
              {
                status: "succeeded",
                runnerProfileJson: { nativeExecutionInput: previous },
              },
            ]);
          }
          if (fields?.runId === heartbeatRuns.id || fields?.run === heartbeatRuns) {
            return makeChain([]);
          }
          return makeChain([
            {
              id: execution.binding.runId,
              runId: execution.binding.runId,
              companyId: execution.binding.companyId,
              agentId: execution.binding.agentId,
              nativeIssueId: execution.binding.issueId,
              nativeSessionId: execution.session.normalizedSessionId,
              runnerInstanceId: "runner-codex-released",
              completionContractId: execution.completionContract.id,
              completionContractSha256: execution.completionContract.sha256,
              agentStatus: "active",
              assigneeAgentId: execution.binding.agentId,
              issueAssigneeAgentId: execution.binding.agentId,
              issueExecutionRunId: execution.binding.runId,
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
              id: execution.binding.issueId,
              companyId: execution.binding.companyId,
              assigneeAgentId: execution.binding.agentId,
              status: "in_progress",
              executionRunId: execution.binding.runId,
              checkoutRunId: null,
            },
          ]);
        }
        if (table === environmentLeases) {
          return makeChain([
            {
              id: "lease-codex-released",
              provider: "remote",
              providerLeaseId: "codex-task-1",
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
            returning: async () => [{ runId: execution.binding.runId, id: execution.binding.runId }],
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
  };
  return db as unknown as Db;
}

function createCodexExecution(cwd: string, runId: string, scopeSuffix = "default"): NativeExecutionInput {
  return buildNativeExecutionInput({
    companyId: "company-released-resume",
    runId,
    agentId: `agent-released-${scopeSuffix}`,
    issue: {
      id: `issue-released-${scopeSuffix}`,
      identifier: "REL-1",
      title: "Resume released codex session",
      description: null,
      workMode: "standard",
    },
    taskPrompt: "Continue the previous turn",
    workspace: {
      id: `workspace-released-${scopeSuffix}`,
      cwd,
      repoUrl: null,
      repoRef: null,
      branchName: null,
    },
    normalizedSessionId: `session-released-${scopeSuffix}`,
    provider: "codex",
    model: null,
    completionContract: {
      id: "contract-released-resume",
      sha256: `sha256:${"a".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Resume released codex session",
        criteria: [{ id: "objective", requirement: "Complete resumed turn" }],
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

describe("released warm sandbox NativeExecutionContext admission budget", () => {
  async function runReleasedCodexResumeCase(config: {
    suffix: string;
    recoverDurationMs: number;
    attachDurationMs: number;
    createLeaseRenewal?: (
      input: Parameters<typeof nativeLeaseRenewal.startNativeSessionExecutionLeaseRenewal>[0],
    ) => nativeLeaseRenewal.NativeExecutionLeaseRenewal;
  }) {
    const root = await mkdtemp(join(tmpdir(), `paperclip-released-${config.suffix}-`));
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
    vi.spyOn(nativeLeaseRenewal, "startNativeSessionExecutionLeaseRenewal").mockImplementation(
      config.createLeaseRenewal ??
        (() => {
          const listeners = new Set<() => void>();
          let renewedDeadline = Date.now() + 60_000;
          const timer = setInterval(() => {
            renewedDeadline = Date.now() + 60_000;
            for (const listener of [...listeners]) listener();
          }, 20_000);
          timer.unref?.();
          return {
            stop: async () => {
              clearInterval(timer);
              listeners.clear();
            },
            remainingMs: () => Math.max(0, renewedDeadline - Date.now()),
            onRenewed: (listener: () => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          } as unknown as nativeLeaseRenewal.NativeExecutionLeaseRenewal;
        }),
    );

    const previous = createCodexExecution(root, `run-codex-${config.suffix}-1`, config.suffix);
    const current = createCodexExecution(root, `run-codex-${config.suffix}-2`, config.suffix);
    const sessionId = previous.session.normalizedSessionId ?? "session-released-resume";
    const durableIdentity = {
      companyId: previous.binding.companyId,
      agentId: previous.binding.agentId,
      issueId: previous.binding.issueId,
      runId: previous.binding.runId,
      sessionId,
      normalizedSessionId: sessionId,
      executionWorkspaceId: previous.binding.executionWorkspaceId,
      runnerInstanceId: "runner-codex-released",
      environmentLeaseId: "lease-prior-codex",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const durableRoot = scopedRunnerdStateRoot(current);
    await mkdir(join(durableRoot, "control-plane"), { recursive: true });
    await mkdir(join(durableRoot, "runner"), { recursive: true });
    await writeFile(
      join(durableRoot, "control-plane", "control-plane-state.json"),
      JSON.stringify({
        schema: "paperclip.runner.durable.control-plane-state.v1",
        identity: durableIdentity,
        commands: [{ status: "completed" }],
        committedEvents: [{ eventType: "run.terminal", envelope: durableIdentity }],
      }),
      "utf8",
    );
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
      runnerInstanceId: "runner-codex-released",
      environmentLeaseId: "lease-prior-codex",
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
      providerSessionId: "codex-thread-1",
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
      // Force recoverSession() rather than relaunchReleased (same as missing local supervisor checkpoint).
      portableSourceTaskId: "source-codex-task",
      remote: { providerLeaseId: "codex-task-1", remoteCwd: "/workspace" },
      revalidate: async () => undefined,
    });

    const createOwner = pluginTaskRuntime.createPluginRunnerTaskOwner;
    vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((ownerInput) => ({
      ...createOwner(ownerInput),
      rebind: vi.fn(),
    }));

    const runnerTask = vi.fn(async (op: { kind: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "codex-task-1",
          warmTaskVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          releaseResumeVersion: 1,
          executionContextVersion: 1 as const,
          runner: { version: "fixture", digest: `sha256:${"b".repeat(64)}` },
        };
      }
      if (op.kind === "status") {
        return { kind: "status", taskId: "codex-task-1", phase: "completed", executionStopped: true };
      }
      if (op.kind === "read_state") {
        return { kind: "state", taskId: "codex-task-1", state: null };
      }
      if (op.kind === "release") return { kind: "released", taskId: "codex-task-1" };
      if (op.kind === "resume") return { kind: "resumed", taskId: "codex-task-1" };
      return { kind: "accepted", taskId: "codex-task-1" };
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });

    const recoveredSession = {
      close: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      snapshot: vi.fn(async () => checkpoint),
    };

    let didStartRecover = false;
    let markRecoverStarted!: () => void;
    const recoverStarted = new Promise<void>((resolve) => {
      markRecoverStarted = () => {
        didStartRecover = true;
        resolve();
      };
    });
    let markAttachStarted!: () => void;
    const attachStarted = new Promise<void>((resolve) => {
      markAttachStarted = resolve;
    });

    mockBackendState.createBackend.mockReturnValue({
      kind: "codex_local",
      recoverSession: async (_cp: unknown, opts: { signal: AbortSignal }) => {
        markRecoverStarted();
        await new Promise<void>((resolve, reject) => {
          if (opts.signal.aborted) {
            reject(opts.signal.reason);
            return;
          }
          const onAbort = () => reject(opts.signal.reason);
          opts.signal.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            opts.signal.removeEventListener("abort", onAbort);
            resolve();
          }, config.recoverDurationMs);
        });
        return { recovered: true, session: recoveredSession };
      },
    });

    mockBackendState.execute.mockImplementation(
      async (options: {
        input: NativeExecutionInput;
        startup?: { deadlineAtMs: number; signal: AbortSignal };
        onSession?: (session: unknown) => Promise<void>;
      }) => {
        markAttachStarted();
        expect(options.startup).toBeDefined();
        await new Promise<void>((resolve, reject) => {
          if (options.startup!.signal.aborted) {
            reject(options.startup!.signal.reason);
            return;
          }
          const onAbort = () => reject(options.startup!.signal.reason);
          options.startup!.signal.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            options.startup!.signal.removeEventListener("abort", onAbort);
            if (options.startup!.deadlineAtMs <= Date.now()) {
              reject(new Error("native_execution_startup_expired"));
              return;
            }
            resolve();
          }, config.attachDurationMs);
        });
        const stateRoot = scopedRunnerdStateRoot(options.input);
        await mkdir(join(stateRoot, "control-plane"), { recursive: true });
        const identity = {
          companyId: options.input.binding.companyId,
          agentId: options.input.binding.agentId,
          issueId: options.input.binding.issueId,
          runId: options.input.binding.runId,
          sessionId: options.input.session.normalizedSessionId,
          normalizedSessionId: options.input.session.normalizedSessionId,
          executionWorkspaceId: options.input.binding.executionWorkspaceId,
          runnerInstanceId: "runner-codex-released",
          environmentLeaseId: "lease-codex-released",
        };
        await writeFile(
          join(stateRoot, "control-plane", "control-plane-state.json"),
          JSON.stringify({
            schema: "paperclip.runner.durable.control-plane-state.v1",
            identity,
            commands: [{ status: "completed" }],
            committedEvents: [{ eventType: "run.terminal", envelope: identity }],
          }),
          "utf8",
        );
        await options.onSession?.(recoveredSession);
        return {
          result: { summary: "done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: `turn-${options.input.binding.runId}`,
          normalizedSessionId: options.input.session.normalizedSessionId,
          providerSessionId: "codex-thread-1",
          driverKind: "codex_app_server",
          driverVersion: "1",
          nativeEventCount: 1,
          highestContiguousSourceSeq: 1,
          usage: null,
        };
      },
    );

    const runOutcome = executePaperclipNativeSession({
      runnerInstanceId: "runner-codex-released",
      useRunnerd: true,
      runnerIngressAuthorized: true,
      managedAiCredentialHome: authHome,
      managedAiAccountIdentity: "grant-openai:user-1:secret-1:0",
      managedAiCredentialIdentity: "grant-openai:user-1:gen-1",
      runnerEnvironment: { OPENAI_API_KEY: "synthetic-key" },
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        environmentId: "env-unikraft",
        remoteCwd: "/workspace",
        leaseId: "lease-codex-released",
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "codex-task-1" },
        runnerTask: runnerTask as never,
      } as never,
      db: createLeaseDb(current, previous),
      execution: current,
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );

    await Promise.race([recoverStarted, runOutcome]);
    if (!didStartRecover) {
      const earlyOutcome = await runOutcome;
      throw new Error(
        `Expected recoverSession to start, got early outcome: ${JSON.stringify(earlyOutcome, (_k, v) =>
          v instanceof Error ? (v.stack ?? v.message) : v,
        )}`,
      );
    }
    await vi.advanceTimersByTimeAsync(config.recoverDurationMs + 1_000);
    await Promise.race([attachStarted, runOutcome]);
    await vi.advanceTimersByTimeAsync(config.attachDurationMs + 1_000);
    return await runOutcome;
  }

  it("keeps startup context alive across slow runner.resume.registration and provider_identity before attachRun", async () => {
    const outcome = await runReleasedCodexResumeCase({
      suffix: "35s",
      recoverDurationMs: 35_000,
      attachDurationMs: 5_000,
    });
    if (outcome.status === "rejected") throw outcome.reason;
    expect(outcome.value).toMatchObject({ exitCode: 0 });
  });

  it("refreshes the attachRun deadline after slow released recovery while staying bounded by remainingMs", async () => {
    const okOutcome = await runReleasedCodexResumeCase({
      suffix: "45s-plus-20s",
      recoverDurationMs: 45_000,
      attachDurationMs: 20_000,
    });
    if (okOutcome.status === "rejected") throw okOutcome.reason;
    expect(okOutcome.value).toMatchObject({ exitCode: 0 });
  });

  it("still clamps post-recovery attachRun deadline to short lease remainingMs", async () => {
    const shortLeaseOutcome = await runReleasedCodexResumeCase({
      suffix: "short-lease",
      recoverDurationMs: 35_000,
      attachDurationMs: 10_000,
      createLeaseRenewal: () =>
        ({
          stop: async () => undefined,
          remainingMs: () => 3_000,
          onRenewed: () => () => {},
        }) as unknown as nativeLeaseRenewal.NativeExecutionLeaseRenewal,
    });
    expect(shortLeaseOutcome.status).toBe("rejected");
    if (shortLeaseOutcome.status === "rejected") {
      expect((shortLeaseOutcome.reason as Error).message).toBe("native_execution_startup_expired");
    }
  });

  it("lets a 45s attachRun succeed after a 35s recoverSession when active lease renewal extends past the initial remainingMs snapshot", async () => {
    const outcome = await runReleasedCodexResumeCase({
      suffix: "35s-recover-45s-attach",
      recoverDurationMs: 35_000,
      attachDurationMs: 45_000,
      createLeaseRenewal: () => {
        const listeners = new Set<() => void>();
        const notify = () => {
          for (const listener of [...listeners]) listener();
        };
        let renewedDeadline = Date.now() + 59_000;
        const firstTimer = setTimeout(() => {
          renewedDeadline = Date.now() + 60_000;
          notify();
        }, 19_000);
        firstTimer.unref?.();
        let interval: ReturnType<typeof setInterval> | undefined;
        const secondTimer = setTimeout(() => {
          renewedDeadline = Date.now() + 60_000;
          notify();
          interval = setInterval(() => {
            renewedDeadline = Date.now() + 60_000;
            notify();
          }, 20_000);
          interval.unref?.();
        }, 39_000);
        secondTimer.unref?.();
        return {
          stop: async () => {
            clearTimeout(firstTimer);
            clearTimeout(secondTimer);
            if (interval) clearInterval(interval);
            listeners.clear();
          },
          remainingMs: () => Math.max(0, renewedDeadline - Date.now()),
          onRenewed: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        } as unknown as nativeLeaseRenewal.NativeExecutionLeaseRenewal;
      },
    });
    if (outcome.status === "rejected") throw outcome.reason;
    expect(outcome.value).toMatchObject({ exitCode: 0 });
  });

  const actualStartLeaseRenewal = nativeLeaseRenewal.startNativeSessionExecutionLeaseRenewal;

  function makeRealLeaseRenewal(
    input: Parameters<typeof nativeLeaseRenewal.startNativeSessionExecutionLeaseRenewal>[0],
    maxRenewals: number,
  ) {
    let renewals = 0;
    const returning = vi.fn(async () => {
      renewals += 1;
      if (renewals > maxRenewals) {
        throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" });
      }
      return [{ runId: input.runId }];
    });
    const coordinator = vi.fn(async () => []);
    const update = vi.fn(() => ({
      set: () => ({
        where: () => ({ returning }),
      }),
    }));
    const select = () => ({ from: () => ({ where: () => ({ limit: coordinator }) }) });
    const execute = vi.fn(async () => {
      const rows = await returning();
      return rows.length ? [{ run_id: input.runId, live: true }] : [];
    });
    const renewalDb = {
      update,
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ update, select, execute }),
    } as unknown as Db;
    return actualStartLeaseRenewal({
      ...input,
      db: renewalDb,
      confirmedDeadline: performance.now() + 60_000,
    });
  }

  it("lets a 75s released recoverSession and 45s attachRun succeed under real active lease renewal", async () => {
    const healthyOutcome = await runReleasedCodexResumeCase({
      suffix: "75s-recover-real-renewal",
      recoverDurationMs: 75_000,
      attachDurationMs: 45_000,
      createLeaseRenewal: (input) => makeRealLeaseRenewal(input, Infinity),
    });
    if (healthyOutcome.status === "rejected") throw healthyOutcome.reason;
    expect(healthyOutcome.value).toMatchObject({ exitCode: 0 });
  });

  it("aborts promptly at the lease deadline when real lease renewal fails during a 75s released recoverSession", async () => {
    const expiredLeaseOutcome = await runReleasedCodexResumeCase({
      suffix: "75s-recover-failed-renewal",
      recoverDurationMs: 75_000,
      attachDurationMs: 5_000,
      createLeaseRenewal: (input) => makeRealLeaseRenewal(input, 0),
    });
    expect(expiredLeaseOutcome.status).toBe("rejected");
    if (expiredLeaseOutcome.status === "rejected") {
      expect((expiredLeaseOutcome.reason as Error).message).toMatch(
        /^(?:native_session_lease_lost|native_session_lease_renewal_deadline|native_execution_startup_expired|native_controller_detached_for_restart)$/,
      );
    }
  });

  it("still enforces the 60s attachRun stage ceiling even when lease renewal continues indefinitely", async () => {
    const hungAttachOutcome = await runReleasedCodexResumeCase({
      suffix: "hung-attach-65s",
      recoverDurationMs: 25_000,
      attachDurationMs: 65_000,
    });
    expect(hungAttachOutcome.status).toBe("rejected");
    if (hungAttachOutcome.status === "rejected") {
      expect((hungAttachOutcome.reason as Error).message).toBe("native_execution_startup_expired");
    }
  });

  it("NativeExecutionContext.extendDeadline shifts timer for active context and ignores finished/aborted contexts", async () => {
    vi.useFakeTimers();
    const execution = createCodexExecution("/workspace", "run-ctx-extend");
    const ctx = new NativeExecutionContext(execution, 10_000);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(ctx.signal.aborted).toBe(false);

    ctx.extendDeadline(10_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(ctx.signal.aborted).toBe(true);
    expect((ctx.signal.reason as Error).message).toBe("native_execution_startup_expired");

    const prevDeadline = ctx.deadlineAtMs;
    ctx.extendDeadline(30_000);
    expect(ctx.deadlineAtMs).toBe(prevDeadline);

    const finishedCtx = new NativeExecutionContext(execution, 10_000);
    finishedCtx.finish();
    const finishedDeadline = finishedCtx.deadlineAtMs;
    await vi.advanceTimersByTimeAsync(1_000);
    finishedCtx.extendDeadline(20_000);
    expect(finishedCtx.deadlineAtMs).toBe(finishedDeadline);
    expect(finishedCtx.signal.aborted).toBe(false);
  });
});
