import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport, runnerdRecoveryInternals } from "./runnerd-codex-transport.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";

function preparedLaunch(
  requirements: RunnerProviderLaunchRequirements,
  root: string,
  configurationId: string,
): PreparedRunnerProviderLaunch {
  return {
    configurationId,
    requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider: createRunnerProviderLaunch(requirements, {
      options: { codexArgs: fakeCodexArgs(root) },
      root,
      cwd: root,
      codexHome: "/guest/.codex",
      codexCommand: fakeCodex,
      providerNodeCommand: process.execPath,
      opencodeProxyPath: "",
      acpxSidecarPath: "",
    }),
  };
}

function localRunnerLauncher(binary: string) {
  return (spec: { args: readonly string[]; environment: NodeJS.ProcessEnv }) => {
    const child = spawn(binary, [...spec.args], { env: spec.environment, stdio: "ignore" });
    return {
      child,
      completion: new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
      }),
    };
  };
}

describe("runnerd warm attach registration and prepareLaunch overlap", () => {
  it("overlaps controlPlaneRegistration and prepareLaunch concurrently during warm attachRun", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-attach-overlap-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "attach-overlap-runner",
      environmentLeaseId: "attach-overlap-lease",
      runId: "run-1",
      normalizedSessionId: "attach-overlap-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let arrived = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("expected registration and prepareLaunch to overlap concurrently")), 1_500),
        ),
      ]);
    };

    let attachPhase = false;
    const registered = new WeakSet<object>();
    const controlPlaneRegistration = vi.fn(async (authority: { start: () => Promise<void> }) => {
      if (attachPhase) await arrive();
      if (!registered.has(authority)) {
        await authority.start();
        registered.add(authority);
      }
      return {
        release: vi.fn(),
        checkpoint: vi.fn(),
      };
    });
    const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements) => {
      if (attachPhase) await arrive();
      return preparedLaunch(requirements, root, attachPhase ? "cfg-run-2" : "cfg-run-1");
    });

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      prepareLaunch,
    });
    try {
      await handle.transport.request("thread/start", { cwd: root, model: "selected-model", dynamicTools: [] });
      attachPhase = true;
      await handle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
      });
      expect(arrived).toBe(2);
      expect(controlPlaneRegistration).toHaveBeenCalledTimes(2);
      expect(prepareLaunch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(join(root, "launch-preparation.json"), "utf8"))).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({
            prepared: expect.objectContaining({ configurationId: "cfg-run-2" }),
          }),
        ]),
      });
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases the acquired control-plane registration if overlapped prepareLaunch fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-attach-overlap-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "attach-overlap-fail-runner",
      environmentLeaseId: "attach-overlap-fail-lease",
      runId: "run-1",
      normalizedSessionId: "attach-overlap-fail-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let attachPhase = false;
    const registered = new WeakSet<object>();
    const attachRelease = vi.fn();
    const controlPlaneRegistration = vi.fn(async (authority: { start: () => Promise<void> }) => {
      if (!registered.has(authority)) {
        await authority.start();
        registered.add(authority);
      }
      return {
        release: attachPhase ? attachRelease : vi.fn(),
        checkpoint: vi.fn(),
      };
    });
    const prepareError = new Error("plugin_prepare_launch_failed");
    const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements) => {
      if (attachPhase) throw prepareError;
      return preparedLaunch(requirements, root, "cfg-run-1");
    });

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      prepareLaunch,
    });
    try {
      await handle.transport.request("thread/start", { cwd: root, model: "selected-model", dynamicTools: [] });
      attachPhase = true;
      await expect(handle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
      })).rejects.toBe(prepareError);
      expect(attachRelease).toHaveBeenCalledTimes(1);
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("overlaps runner.attach.readiness with registration concurrently during warm attachRun without prepareLaunch", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-attach-readiness-reg-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "attach-readiness-reg-runner",
      environmentLeaseId: "attach-readiness-reg-lease",
      runId: "run-1",
      normalizedSessionId: "attach-readiness-reg-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let arrived = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`expected readiness and registration to overlap concurrently (arrived=${arrived})`)), 1_500),
        ),
      ]);
    };

    let attachPhase = false;
    const registered = new WeakSet<object>();
    const controlPlaneRegistration = vi.fn(async (authority: { start: () => Promise<void> }) => {
      if (attachPhase) await arrive();
      if (!registered.has(authority)) {
        await authority.start();
        registered.add(authority);
      }
      return {
        release: vi.fn(),
        checkpoint: vi.fn(),
      };
    });
    const measureOperation = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (attachPhase && name === "runner.attach.readiness") await arrive();
      return fn();
    };

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(root),
      runnerBinary: binary,
      runnerArtifact: artifact,
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      measureOperation,
    });
    try {
      await handle.transport.request("thread/start", { cwd: root, model: "selected-model", dynamicTools: [] });
      attachPhase = true;
      await handle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
      });
      expect(arrived).toBe(2);
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails fast and releases the acquired control-plane registration if overlapped runner.attach.readiness fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-attach-readiness-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "attach-readiness-fail-runner",
      environmentLeaseId: "attach-readiness-fail-lease",
      runId: "run-1",
      normalizedSessionId: "attach-readiness-fail-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let attachPhase = false;
    const registered = new WeakSet<object>();
    const attachRelease = vi.fn();
    const controlPlaneRegistration = vi.fn(async (authority: { start: () => Promise<void> }) => {
      if (!registered.has(authority)) {
        await authority.start();
        registered.add(authority);
      }
      return {
        release: attachPhase ? attachRelease : vi.fn(),
        checkpoint: vi.fn(),
      };
    });
    const readinessError = new Error("attach_readiness_failed");
    const measureOperation = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (attachPhase && name === "runner.attach.readiness") throw readinessError;
      return fn();
    };

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(root),
      runnerBinary: binary,
      runnerArtifact: artifact,
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      measureOperation,
    });
    try {
      await handle.transport.request("thread/start", { cwd: root, model: "selected-model", dynamicTools: [] });
      attachPhase = true;
      await expect(handle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
      })).rejects.toBe(readinessError);
      await vi.waitFor(() => expect(attachRelease).toHaveBeenCalledTimes(1), { timeout: 1_000 });
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prefetches endpoint on adopted open, avoids immediate isAlive probes on quick warm attach, and still detects adopted runner exits on stalled waits", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-adopted-probe-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "adopted-probe-runner",
      environmentLeaseId: "adopted-probe-lease",
      runId: "run-1",
      normalizedSessionId: "adopted-probe-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let sharedPort: number | undefined;
    const firstRegistration = vi.fn(async (authority: { start: (port?: number) => Promise<void>; connectUrl: string }) => {
      await authority.start(sharedPort);
      sharedPort = Number(new URL(authority.connectUrl).port);
      return {
        release: vi.fn(),
        checkpoint: vi.fn(),
      };
    });

    let runnerPid: number | null = null;
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(root),
      runnerBinary: binary,
      runnerArtifact: artifact,
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: firstRegistration,
    });
    let adopted: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
    try {
      const opened = await first.transport.request("thread/start", { cwd: root, model: "selected-model", dynamicTools: [] }) as {
        thread: { id: string; sessionId: string };
      };
      runnerPid = first.evidence().runnerPid;
      expect(runnerPid).toEqual(expect.any(Number));
      const startedAt = first.transport.processInfo!().startedAt;
      await first.detachControllerForRestart();

      const callOrder: string[] = [];
      let simulateExited = false;
      let slowIsAlive = false;
      let activationWaitDurationMs = 0;
      const isAlive = vi.fn(async () => {
        if (slowIsAlive) {
          await new Promise<void>((resolve) => setTimeout(resolve, 400));
        }
        if (simulateExited) return false;
        try {
          process.kill(runnerPid!, 0);
          return true;
        } catch {
          return false;
        }
      });
      const registered = new WeakSet<object>();
      const prefetchEndpoint = vi.fn(() => {
        callOrder.push("prefetchEndpoint");
      });
      const controlPlaneRegistration = vi.fn(async (authority: { start: (port?: number) => Promise<void> }) => {
        if (!registered.has(authority)) {
          await authority.start(sharedPort);
          registered.add(authority);
        }
        return {
          prefetchEndpoint,
          activate: vi.fn(async () => {
            callOrder.push("activate");
          }),
          release: vi.fn(),
          checkpoint: vi.fn(),
        };
      });

      const observedResumeSpans: string[] = [];
      adopted = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        codexCommand: fakeCodex,
        codexArgs: fakeCodexArgs(root),
        runnerBinary: binary,
        runnerArtifact: artifact,
        stateDirectory: root,
        prpIdentity: identity,
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration,
        measureOperation: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
          if (name.startsWith("runner.resume.")) observedResumeSpans.push(name);
          if (name === "runner.attach.activation_wait") {
            const startedAtMs = Date.now();
            try {
              return await fn();
            } finally {
              activationWaitDurationMs = Date.now() - startedAtMs;
            }
          }
          return fn();
        },
        adoptExistingRunner: {
          pid: runnerPid!,
          processGroupId: runnerPid,
          startedAt,
          isAlive,
          signal: (sig: NodeJS.Signals) => {
            try {
              process.kill(runnerPid!, sig);
              return true;
            } catch {
              return false;
            }
          },
        },
      });

      await adopted.transport.request("thread/read", {});
      expect(prefetchEndpoint).toHaveBeenCalledTimes(1);
      expect(callOrder.slice(0, 2)).toEqual(["prefetchEndpoint", "activate"]);
      expect(observedResumeSpans).toEqual(
        expect.arrayContaining([
          "runner.resume.registration",
          "runner.resume.activate",
          "runner.resume.adopted_connection",
        ]),
      );

      // Quick warm attach activation_wait must not block on a slow (400ms) remote isAlive() RPC.
      slowIsAlive = true;
      await adopted.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
      });
      slowIsAlive = false;
      expect(activationWaitDurationMs).toBeLessThan(250);

      // A stalled wait when the adopted runner exits must still probe isAlive() and fail closed.
      isAlive.mockClear();
      simulateExited = true;
      process.kill(runnerPid!, "SIGKILL");
      await expect(
        adopted.transport.attachRun!({
          runId: "run-3",
          turnId: "turn-3",
          itemId: "item-3",
        }),
      ).rejects.toThrow(/runner_exited|exited|closed|pending/);
      expect(isAlive).toHaveBeenCalled();
    } finally {
      await adopted?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      if (runnerPid !== null) {
        try {
          process.kill(runnerPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("awaitAdoptedRunnerAuthentication wakes on state change without immediate isAlive RPC, honors isExitObserved, and probes at cadence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
    try {
      // 1. Quick authentication wakes immediately via waitForStateChange without calling isAlive().
      let connections = 0;
      let wakeStateChange: () => void = () => undefined;
      const isAliveQuick = vi.fn(async () => true);
      const quickPromise = runnerdRecoveryInternals.awaitAdoptedRunnerAuthentication({
        activeConnectionCount: () => connections,
        isAlive: isAliveQuick,
        isExitObserved: () => false,
        waitForStateChange: (maxDelayMs) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wakeStateChange = () => undefined;
              resolve();
            }, maxDelayMs);
            wakeStateChange = () => {
              clearTimeout(timer);
              wakeStateChange = () => undefined;
              resolve();
            };
          }),
        probeIntervalMs: 250,
        throwIfFailed: () => undefined,
        failure: new Promise<never>(() => undefined),
        timeoutMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      connections = 1;
      wakeStateChange();
      await quickPromise;
      expect(isAliveQuick).not.toHaveBeenCalled();

      // 2. Observed exit fails immediately without invoking isAlive().
      const isAliveObserved = vi.fn(async () => true);
      await expect(
        runnerdRecoveryInternals.awaitAdoptedRunnerAuthentication({
          activeConnectionCount: () => 0,
          isAlive: isAliveObserved,
          isExitObserved: () => true,
          probeIntervalMs: 250,
          throwIfFailed: () => undefined,
          failure: new Promise<never>(() => undefined),
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow("native_adopted_runner_exited");
      expect(isAliveObserved).not.toHaveBeenCalled();

      // 3. Stalled authentication probes isAlive() at 250ms cadence and fails closed when false.
      const isAliveStalled = vi.fn(async () => false);
      const stalledPromise = runnerdRecoveryInternals
        .awaitAdoptedRunnerAuthentication({
          activeConnectionCount: () => 0,
          isAlive: isAliveStalled,
          isExitObserved: () => false,
          probeIntervalMs: 250,
          throwIfFailed: () => undefined,
          failure: new Promise<never>(() => undefined),
          timeoutMs: 5_000,
        })
        .then(
          () => "ok",
          (error: Error) => error.message,
        );
      await vi.advanceTimersByTimeAsync(200);
      expect(isAliveStalled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(75);
      expect(await stalledPromise).toContain("native_adopted_runner_exited");
      expect(isAliveStalled).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("overlaps prepareLaunch with controlPlaneRegistration, prefetches endpoint before activate, and emits resume timing spans on non-adopted resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-resume-spans-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "resume-spans-runner",
      environmentLeaseId: "resume-spans-lease",
      runId: "run-1",
      normalizedSessionId: "resume-spans-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        await authority.start();
        return { release: vi.fn(), checkpoint: vi.fn() };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-1"),
    });
    let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.transport.close();

      const observedResumeSpans: string[] = [];
      let prepareInFlight = false;
      let sawPrepareAndArchiveOverlap = false;
      let sawPrepareAndRegistrationOverlap = false;
      let sawQueuedRunAttachAtActivate = false;
      let sawPrefetchBeforeActivate = false;
      let releasePrepare!: () => void;
      const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
      const prefetchEndpoint = vi.fn();
      const controlPlaneRegistration = vi.fn(async (authority: { start: () => Promise<void>; store: { state: { runAttachTemplate?: unknown; commands: Array<{ type: string }> } } }) => {
        if (prepareInFlight) sawPrepareAndRegistrationOverlap = true;
        releasePrepare();
        await authority.start();
        return {
          release: vi.fn(),
          checkpoint: vi.fn(),
          prefetchEndpoint,
          activate: () => {
            sawPrefetchBeforeActivate = prefetchEndpoint.mock.calls.length === 1;
            sawQueuedRunAttachAtActivate =
              authority.store.state.runAttachTemplate != null
              && authority.store.state.commands.some((command) => command.type === "run.attach");
          },
          ready: async () => undefined,
        };
      });
      const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements) => {
        prepareInFlight = true;
        try {
          await prepareGate;
          return preparedLaunch(requirements, root, "cfg-run-2");
        } finally {
          prepareInFlight = false;
        }
      });

      resumed = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: artifact,
        runnerProcessLauncher: localRunnerLauncher(binary),
        stateDirectory: root,
        readRunnerState: async () => JSON.parse(await readFile(join(root, "runner/runner-state.json"), "utf8")),
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => {
          if (prepareInFlight) sawPrepareAndArchiveOverlap = true;
          const path = join(root, "runner/runner-state.json");
          const prior = JSON.parse(await readFile(path, "utf8"));
          await rename(path, join(root, "prior-runner-state.json"));
          return prior;
        },
        prpIdentity: { ...identity, runId: "run-2", turnId: "turn-2", itemId: "item-2" },
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration,
        prepareLaunch,
        measureOperation: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
          if (name.startsWith("runner.resume.")) observedResumeSpans.push(name);
          return fn();
        },
      });
      await resumed.transport.request("thread/read", {});
      expect(sawPrepareAndArchiveOverlap).toBe(true);
      expect(sawPrepareAndRegistrationOverlap).toBe(true);
      expect(sawPrefetchBeforeActivate).toBe(true);
      expect(sawQueuedRunAttachAtActivate).toBe(true);
      expect(controlPlaneRegistration).toHaveBeenCalledTimes(1);
      expect(prepareLaunch).toHaveBeenCalledTimes(1);
      expect(observedResumeSpans).toEqual(
        expect.arrayContaining([
          "runner.resume.prepare_provider",
          "runner.resume.registration",
          "runner.resume.checkpoint_flush",
          "runner.resume.activate",
          "runner.resume.registration_ready",
          "runner.resume.attach_command",
          "runner.resume.provider_identity",
        ]),
      );
    } finally {
      await resumed?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases overlapped control-plane registration if prepareLaunch fails on non-adopted resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-resume-overlap-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "resume-overlap-fail-runner",
      environmentLeaseId: "resume-overlap-fail-lease",
      runId: "run-1",
      normalizedSessionId: "resume-overlap-fail-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        await authority.start();
        return { release: vi.fn(), checkpoint: vi.fn() };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-1"),
    });
    let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.transport.close();

      const release = vi.fn(async () => undefined);
      let prepareInFlight = false;
      let overlapped = false;
      let releasePrepare!: () => void;
      const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
      resumed = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: artifact,
        runnerProcessLauncher: localRunnerLauncher(binary),
        stateDirectory: root,
        readRunnerState: async () => JSON.parse(await readFile(join(root, "runner/runner-state.json"), "utf8")),
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => {
          const path = join(root, "runner/runner-state.json");
          const prior = JSON.parse(await readFile(path, "utf8"));
          await rename(path, join(root, "prior-runner-state.json"));
          return prior;
        },
        prpIdentity: { ...identity, runId: "run-2", turnId: "turn-2", itemId: "item-2" },
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration: async () => {
          if (prepareInFlight) overlapped = true;
          releasePrepare();
          return { release, checkpoint: vi.fn() };
        },
        prepareLaunch: async () => {
          prepareInFlight = true;
          try {
            await prepareGate;
            throw new Error("resume_prepare_launch_rejected");
          } finally {
            prepareInFlight = false;
          }
        },
      });
      await expect(resumed.transport.request("thread/read", {})).rejects.toThrow("resume_prepare_launch_rejected");
      expect(overlapped).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await resumed?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("propagates authority rotation error without committing prefetched prepareLaunch when archive fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-resume-archive-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "resume-archive-fail-runner",
      environmentLeaseId: "resume-archive-fail-lease",
      runId: "run-1",
      normalizedSessionId: "resume-archive-fail-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        await authority.start();
        return { release: vi.fn(), checkpoint: vi.fn() };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-1"),
    });
    let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.transport.close();

      const controlPlaneRegistration = vi.fn();
      resumed = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: artifact,
        runnerProcessLauncher: localRunnerLauncher(binary),
        stateDirectory: root,
        readRunnerState: async () => JSON.parse(await readFile(join(root, "runner/runner-state.json"), "utf8")),
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => {
          throw new Error("external_archive_failed");
        },
        prpIdentity: { ...identity, runId: "run-2", turnId: "turn-2", itemId: "item-2" },
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration,
        prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-2"),
      });
      await expect(resumed.transport.request("thread/read", {})).rejects.toThrow("external_archive_failed");
      expect(controlPlaneRegistration).not.toHaveBeenCalled();
      const saved = JSON.parse(await readFile(join(root, "launch-preparation.json"), "utf8")) as {
        entries: Array<{ prepared: { configurationId: string } }>;
      };
      expect(saved.entries.map((entry) => entry.prepared.configurationId)).toEqual(["cfg-run-1"]);
    } finally {
      await resumed?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases overlapped control-plane registration when committing prefetched prepareLaunch throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-resume-commit-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "resume-commit-fail-runner",
      environmentLeaseId: "resume-commit-fail-lease",
      runId: "run-1",
      normalizedSessionId: "resume-commit-fail-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        await authority.start();
        return { release: vi.fn(), checkpoint: vi.fn() };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-1"),
    });
    let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.transport.close();

      const release = vi.fn();
      resumed = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: artifact,
        runnerProcessLauncher: localRunnerLauncher(binary),
        stateDirectory: root,
        readRunnerState: async () => JSON.parse(await readFile(join(root, "runner/runner-state.json"), "utf8")),
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => {
          const path = join(root, "runner/runner-state.json");
          const prior = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
          await rename(path, join(root, "prior-runner-state.json"));
          return prior;
        },
        prpIdentity: { ...identity, runId: "run-2", turnId: "turn-2", itemId: "item-2" },
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration: async (authority) => {
          await authority.start();
          return { release, checkpoint: vi.fn() };
        },
        prepareLaunch: async (requirements) => {
          const launch = preparedLaunch(requirements, root, "cfg-run-2");
          await rm(join(root, "launch-preparation.json"), { force: true });
          await mkdir(join(root, "launch-preparation.json"));
          return launch;
        },
      });
      await expect(resumed.transport.request("thread/read", {})).rejects.toThrow(
        /Private state path is not a regular file/,
      );
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await resumed?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("overlaps prepareLaunch with controlPlaneRegistration and flushCheckpoint with activate on bootstrap", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-bootstrap-overlap-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "bootstrap-overlap-runner",
      environmentLeaseId: "bootstrap-overlap-lease",
      runId: "run-1",
      normalizedSessionId: "bootstrap-overlap-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    let prepareInFlight = false;
    let sawPrepareAndRegistrationOverlap = false;
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });

    let flushInFlight = false;
    let sawFlushAndActivateOverlap = false;
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });
    let persistedCount = 0;

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        if (prepareInFlight) sawPrepareAndRegistrationOverlap = true;
        releasePrepare();
        authority.setCheckpointPersistence(async () => {
          persistedCount += 1;
          if (persistedCount === 1) {
            flushInFlight = true;
            try {
              await flushGate;
            } finally {
              flushInFlight = false;
            }
          }
        });
        await authority.start();
        return {
          activate: async () => {
            if (flushInFlight) sawFlushAndActivateOverlap = true;
            releaseFlush();
          },
          release: vi.fn(),
          checkpoint: vi.fn(),
        };
      },
      prepareLaunch: async (requirements) => {
        prepareInFlight = true;
        try {
          await prepareGate;
          return preparedLaunch(requirements, root, "cfg-bootstrap-1");
        } finally {
          prepareInFlight = false;
        }
      },
    });
    try {
      const opened = (await bundle.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      expect(opened.thread.id.length).toBeGreaterThan(0);
      expect(sawPrepareAndRegistrationOverlap).toBe(true);
      expect(sawFlushAndActivateOverlap).toBe(true);
      expect(persistedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await bundle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("releases overlapped controlPlaneRegistration when prepareLaunch rejects on bootstrap", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-bootstrap-prepare-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const release = vi.fn(async () => undefined);
    let prepareInFlight = false;
    let overlapped = false;
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      controlPlaneRegistration: async () => {
        if (prepareInFlight) overlapped = true;
        releasePrepare();
        return { release, checkpoint: vi.fn() };
      },
      prepareLaunch: async () => {
        prepareInFlight = true;
        try {
          await prepareGate;
          throw new Error("bootstrap_prepare_launch_rejected");
        } finally {
          prepareInFlight = false;
        }
      },
    });
    try {
      await expect(bundle.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })).rejects.toThrow("bootstrap_prepare_launch_rejected");
      expect(overlapped).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await bundle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when overlapped bootstrap flushCheckpoint rejects", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-bootstrap-flush-fail-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    let flushStarted!: () => void;
    const flushStartedPromise = new Promise<void>((resolve) => { flushStarted = resolve; });
    let rejectFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => { rejectFlush = resolve; });
    let activatedDuringFlush = false;
    let flushInFlight = false;

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      controlPlaneRegistration: async (authority) => {
        authority.setCheckpointPersistence(async () => {
          flushInFlight = true;
          flushStarted();
          try {
            await flushGate;
            throw new Error("bootstrap_checkpoint_flush_failed");
          } finally {
            flushInFlight = false;
          }
        });
        await authority.start();
        return {
          activate: async () => {
            await flushStartedPromise;
            if (flushInFlight) activatedDuringFlush = true;
            rejectFlush();
          },
          release: vi.fn(),
          checkpoint: vi.fn(),
        };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-flush-fail"),
    });
    try {
      await expect(bundle.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })).rejects.toThrow("bootstrap_checkpoint_flush_failed");
      expect(activatedDuringFlush).toBe(true);
    } finally {
      await bundle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("overlaps flushCheckpoint with activate on remote resume and fails closed on flush error", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-resume-flush-overlap-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "resume-flush-overlap-runner",
      environmentLeaseId: "resume-flush-overlap-lease",
      runId: "run-1",
      normalizedSessionId: "resume-flush-overlap-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration: async (authority) => {
        await authority.start();
        return { release: vi.fn(), checkpoint: vi.fn() };
      },
      prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-1"),
    });
    let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.transport.close();

      let flushInFlight = false;
      let sawFlushAndActivateOverlap = false;
      let releaseFlush!: () => void;
      const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });

      resumed = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: artifact,
        runnerProcessLauncher: localRunnerLauncher(binary),
        stateDirectory: root,
        readRunnerState: async () => JSON.parse(await readFile(join(root, "runner/runner-state.json"), "utf8")),
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => {
          const path = join(root, "runner/runner-state.json");
          const prior = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
          await rename(path, join(root, "prior-runner-state.json"));
          return prior;
        },
        prpIdentity: { ...identity, runId: "run-2", turnId: "turn-2", itemId: "item-2" },
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        controlPlaneRegistration: async (authority) => {
          authority.setCheckpointPersistence(async () => {
            flushInFlight = true;
            try {
              await flushGate;
              throw new Error("resume_checkpoint_flush_failed");
            } finally {
              flushInFlight = false;
            }
          });
          await authority.start();
          return {
            activate: async () => {
              if (flushInFlight) sawFlushAndActivateOverlap = true;
              releaseFlush();
            },
            release: vi.fn(),
            checkpoint: vi.fn(),
          };
        },
        prepareLaunch: async (requirements) => preparedLaunch(requirements, root, "cfg-run-2"),
      });
      await expect(resumed.transport.request("thread/read", {})).rejects.toThrow("resume_checkpoint_flush_failed");
      expect(sawFlushAndActivateOverlap).toBe(true);
    } finally {
      await resumed?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
