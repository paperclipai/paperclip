import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport } from "./runnerd-codex-transport.js";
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

  it("overlaps runner.attach.readiness with registration and prepareLaunch concurrently during warm attachRun", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-attach-3way-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "attach-3way-runner",
      environmentLeaseId: "attach-3way-lease",
      runId: "run-1",
      normalizedSessionId: "attach-3way-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    let arrived = 0;
    let releaseAll!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 3) releaseAll();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`expected readiness, registration, and prepareLaunch to overlap concurrently (arrived=${arrived})`)), 1_500),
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
    const measureOperation = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (attachPhase && name === "runner.attach.readiness") await arrive();
      return fn();
    };

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      prepareLaunch,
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
      expect(arrived).toBe(3);
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases the acquired control-plane registration if overlapped runner.attach.readiness fails", async () => {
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
    const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements) =>
      preparedLaunch(requirements, root, attachPhase ? "cfg-run-2" : "cfg-run-1"),
    );
    const readinessError = new Error("attach_readiness_failed");
    const measureOperation = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (attachPhase && name === "runner.attach.readiness") throw readinessError;
      return fn();
    };

    const handle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: artifact,
      runnerProcessLauncher: localRunnerLauncher(binary),
      stateDirectory: root,
      prpIdentity: identity,
      controlPlaneRegistration,
      prepareLaunch,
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
      expect(attachRelease).toHaveBeenCalledTimes(1);
    } finally {
      await handle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
