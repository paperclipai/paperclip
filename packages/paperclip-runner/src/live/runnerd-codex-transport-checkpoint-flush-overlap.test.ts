import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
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

describe("runnerd remote checkpoint flush overlap", () => {
  it("overlaps flushCheckpoint with activate on remote bootstrap while keeping prepareLaunch before registration", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-bootstrap-flush-overlap-"));
    const binary = defaultCapabilityRunnerdBinary();
    const artifact = {
      version: "0.3.0",
      digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}`,
    };
    const identity = {
      runnerInstanceId: "bootstrap-flush-overlap-runner",
      environmentLeaseId: "bootstrap-flush-overlap-lease",
      runId: "run-1",
      normalizedSessionId: "bootstrap-flush-overlap-session",
      turnId: "turn-1",
      itemId: "item-1",
    };

    const order: string[] = [];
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
        order.push("register");
        expect(authority.store.state.commands.map((command) => command.type)).toEqual(["run.prepare", "session.open"]);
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
        order.push("prepare");
        return preparedLaunch(requirements, root, "cfg-bootstrap-1");
      },
    });
    try {
      const opened = (await bundle.transport.request("thread/start", {
        cwd: root,
        model: "selected-model",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      expect(opened.thread.id.length).toBeGreaterThan(0);
      expect(order).toEqual(["prepare", "register"]);
      expect(sawFlushAndActivateOverlap).toBe(true);
      expect(persistedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await bundle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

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
