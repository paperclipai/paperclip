import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import type { DurablePrpCheckpoint, DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import { inspectUnclaimedBootstrapCheckpoint } from "../control-plane/durable-prp-control-plane.js";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, type RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport, defaultCapabilityRunnerdBinary } from "./runnerd-codex-transport.js";

const fakeCodex = resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server");

function runnerArtifact(binary: string) {
  return {
    version: "0.3.0",
    digest: `sha256:${createHash("sha256").update(readFileSync(binary)).digest("hex")}`,
  };
}

function makeIdentity(token: string) {
  return {
    runnerInstanceId: `runner-${token}`,
    environmentLeaseId: `lease-${token}`,
    runId: `run-${token}`,
    normalizedSessionId: `session-${token}`,
    turnId: `turn-${token}`,
    itemId: `item-${token}`,
  };
}

function spawnLocalRunner(binary: string) {
  return (spec: { command: string; args: readonly string[]; environment: NodeJS.ProcessEnv }) => {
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

it("replaces an unclaimed bootstrap runAttachTemplate and run.prepare payload on retry without prepareLaunch", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-unclaimed-attach-"));
  const stateDir = join(root, "state");
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const binary = defaultCapabilityRunnerdBinary();
  const artifact = runnerArtifact(binary);
  const identity = makeIdentity("no-prepare-launch");
  const checkpoints: DurablePrpCheckpoint[] = [];
  const stateFile1 = join(root, "fake-codex-attempt-1.json");
  const stateFile2 = join(root, "fake-codex-attempt-2.json");
  const stateFile3 = join(root, "fake-codex-attempt-3.json");

  try {
    const failAtRegistration = async (stateFile: string) => {
      let coreRef!: DurablePrpControlPlane;
      const bundle = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        stateDirectory: stateDir,
        runnerBinary: binary,
        runnerArtifact: artifact,
        codexCommand: fakeCodex,
        codexArgs: ["--state-file", stateFile],
        prpIdentity: identity,
        controlPlaneRegistration: async (core) => {
          coreRef = core;
          core.setCheckpointPersistence(async (snapshot) => {
            checkpoints.push(snapshot);
          });
          await core.flushCheckpoint();
          throw new Error("Runner connection endpoint could not be acquired (HTTP 429).");
        },
        runnerProcessLauncher: () => {
          throw new Error("runner must not launch when registration fails");
        },
      });
      try {
        await expect(bundle.transport.request("thread/start", { cwd, dynamicTools: [] })).rejects.toThrow("HTTP 429");
      } finally {
        await bundle.transport.close().catch(() => undefined);
      }
      return coreRef;
    };

    // Attempt 1 fails before any bootstrap ticket is issued or runner connects.
    await failAtRegistration(stateFile1);
    expect(checkpoints).toHaveLength(1);
    const proof1 = inspectUnclaimedBootstrapCheckpoint(checkpoints[0]!.records, identity);
    expect(proof1).not.toBeNull();
    checkpoints[0]!.restoreSessionDirectory(stateDir);

    // Attempt 2 retries as an unclaimed bootstrap with a changed runAttachTemplate (different codexArgs)
    // and also fails at ingress acquisition; the unclaimed checkpoint must update atomically.
    await failAtRegistration(stateFile2);
    expect(checkpoints).toHaveLength(2);
    const proof2 = inspectUnclaimedBootstrapCheckpoint(checkpoints[1]!.records, identity);
    expect(proof2).not.toBeNull();
    expect(proof2!.fingerprint).not.toBe(proof1!.fingerprint);
    expect(JSON.parse(checkpoints[1]!.records.get("run-attach-template")!).provider.args).toContain(stateFile2);
    expect(JSON.parse(checkpoints[1]!.records.get("command:1")!).payload.provider.args).toContain(stateFile2);
    checkpoints[1]!.restoreSessionDirectory(stateDir);

    // Attempt 3 retries again with a third runAttachTemplate and succeeds.
    const registered = new WeakSet<object>();
    const bundle3 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      stateDirectory: stateDir,
      runnerBinary: binary,
      runnerArtifact: artifact,
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", stateFile3],
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        if (!registered.has(core)) {
          core.setCheckpointPersistence(async (snapshot) => {
            checkpoints.push(snapshot);
          });
          await core.start();
          registered.add(core);
        }
        return { release: () => undefined };
      },
      runnerProcessLauncher: spawnLocalRunner(binary),
    });
    try {
      await bundle3.transport.request("thread/start", { cwd, dynamicTools: [] });
      const latestCheckpoint = checkpoints.at(-1)!;
      expect(JSON.parse(latestCheckpoint.records.get("run-attach-template")!).provider.args).toContain(stateFile3);
      const prepareCommand = JSON.parse(latestCheckpoint.records.get("command:1")!);
      expect(prepareCommand.payload.provider.args).toContain(stateFile3);
      expect(prepareCommand.status).toBe("completed");
      // Runner actually received Attempt 3's run.prepare args (stateFile3), not Attempt 1's (stateFile1).
      expect(JSON.parse(await readFile(stateFile3, "utf8"))).toBeTruthy();
    } finally {
      await bundle3.transport.close().catch(() => undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("replaces an unclaimed bootstrap runAttachTemplate and prepared launch on retry with prepareLaunch", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-unclaimed-prepare-launch-"));
  const stateDir = join(root, "state");
  const cwd1 = join(root, "vm-1");
  const cwd2 = join(root, "vm-2");
  await mkdir(cwd1, { recursive: true });
  await mkdir(cwd2, { recursive: true });
  const binary = defaultCapabilityRunnerdBinary();
  const artifact = runnerArtifact(binary);
  const identity = makeIdentity("prepare-launch");
  let attempt = 0;

  const makePrepareLaunch = () => async (requirements: RunnerProviderLaunchRequirements) => {
    attempt += 1;
    const cwd = attempt === 1 ? cwd1 : cwd2;
    const stateFile = join(root, `codex-${attempt}.json`);
    return {
      configurationId: `plugin-${attempt}`,
      requirementsDigest: runnerLaunchRequirementsDigest(requirements),
      provider: createRunnerProviderLaunch(requirements, {
        options: { codexArgs: ["--state-file", stateFile] },
        root: cwd,
        cwd,
        codexHome: join(cwd, "codex-home"),
        codexCommand: fakeCodex,
        providerNodeCommand: process.execPath,
        opencodeProxyPath: "",
        acpxSidecarPath: "",
      }),
    };
  };

  try {
    const checkpoints: DurablePrpCheckpoint[] = [];
    const bundle1 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      stateDirectory: stateDir,
      runnerBinary: binary,
      runnerArtifact: artifact,
      externallySandboxed: true,
      prepareLaunch: makePrepareLaunch(),
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        core.setCheckpointPersistence(async (snapshot) => {
          checkpoints.push(snapshot);
        });
        await core.flushCheckpoint();
        throw new Error("Runner connection endpoint could not be acquired (HTTP 429).");
      },
      runnerProcessLauncher: () => {
        throw new Error("runner must not launch when registration fails");
      },
    });
    try {
      await expect(bundle1.transport.request("thread/start", { cwd: cwd1, dynamicTools: [] })).rejects.toThrow("HTTP 429");
    } finally {
      await bundle1.transport.close().catch(() => undefined);
    }
    checkpoints[0]!.restoreSessionDirectory(stateDir);

    const registered = new WeakSet<object>();
    const bundle2 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      stateDirectory: stateDir,
      runnerBinary: binary,
      runnerArtifact: artifact,
      externallySandboxed: true,
      prepareLaunch: makePrepareLaunch(),
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        if (!registered.has(core)) {
          await core.start();
          registered.add(core);
        }
        return { release: () => undefined };
      },
      runnerProcessLauncher: spawnLocalRunner(binary),
    });
    try {
      const opened = await bundle2.transport.request("thread/start", { cwd: cwd2, dynamicTools: [] });
      expect(opened).toMatchObject({ cwd: cwd2 });
      const activeControlState = JSON.parse(await readFile(join(stateDir, "control-plane", "control-plane-state.json"), "utf8"));
      expect(activeControlState.runAttachTemplate.provider.cwd).toBe(cwd2);
      expect(activeControlState.commands[0].payload.provider.cwd).toBe(cwd2);
      expect(activeControlState.preparedLaunchConfigurations).toEqual([{ identity, configurationId: "plugin-2" }]);
    } finally {
      await bundle2.transport.close().catch(() => undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("fails closed with attachment template conflict once a bootstrap ticket was issued or runner authenticated", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-claimed-template-conflict-"));
  const stateDir = join(root, "state");
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const binary = defaultCapabilityRunnerdBinary();
  const artifact = runnerArtifact(binary);
  const identity = makeIdentity("claimed");

  try {
    // Attempt 1 starts, issues a bootstrap ticket (launcher sees ticket), and fails before runner connects.
    const registered = new WeakSet<object>();
    const bundle1 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      homeMode: "preconfigured",
      environment: { HOME: root, CODEX_HOME: join(root, "codex-home") },
      stateDirectory: stateDir,
      runnerBinary: binary,
      runnerArtifact: artifact,
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", join(root, "codex-1.json")],
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        if (!registered.has(core)) {
          await core.start();
          registered.add(core);
        }
        return { release: () => undefined };
      },
      runnerProcessLauncher: () => {
        return {
          child: { pid: undefined, exitCode: 1, signalCode: null, kill: () => false },
          completion: Promise.resolve({ code: 1, signal: null, stdout: "", stderr: "spawn failed after ticket issued" }),
        };
      },
    });
    try {
      await expect(bundle1.transport.request("thread/start", { cwd, dynamicTools: [] })).rejects.toThrow();
    } finally {
      await bundle1.transport.close().catch(() => undefined);
    }

    // Attempt 2 tries to replace the template after a ticket was already issued -> MUST fail closed.
    const bundle2 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      homeMode: "preconfigured",
      environment: { HOME: root, CODEX_HOME: join(root, "codex-home") },
      stateDirectory: stateDir,
      runnerBinary: binary,
      runnerArtifact: artifact,
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", join(root, "codex-2.json")],
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        await core.start();
        return { release: () => undefined };
      },
      runnerProcessLauncher: () => {
        throw new Error("runner must not launch on claimed template conflict");
      },
    });
    try {
      await expect(bundle2.transport.request("thread/start", { cwd, dynamicTools: [] })).rejects.toThrow(
        "Durable PRP run attachment template conflicts.",
      );
    } finally {
      await bundle2.transport.close().catch(() => undefined);
    }

    // Ensure state file on disk was not overwritten with codex-2.json.
    const saved = await readFile(join(stateDir, "control-plane", "control-plane-state.json"), "utf8");
    expect(saved).toContain("codex-1.json");
    expect(saved).not.toContain("codex-2.json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("fails closed with attachment template conflict after a runner authenticated and received run.prepare", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-delivered-template-conflict-"));
  const stateDir1 = join(root, "state-1");
  const stateDir2 = join(root, "state-2");
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const binary = defaultCapabilityRunnerdBinary();
  const artifact = runnerArtifact(binary);
  const identity = makeIdentity("delivered");
  const checkpoints: DurablePrpCheckpoint[] = [];

  try {
    const bundle1 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      stateDirectory: stateDir1,
      runnerBinary: binary,
      runnerArtifact: artifact,
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", join(root, "codex-delivered-1.json")],
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        core.setCheckpointPersistence(async (snapshot) => {
          checkpoints.push(snapshot);
        });
        await core.start();
        return { connectUrl: core.connectUrl, release: () => core.stop() };
      },
      runnerProcessLauncher: spawnLocalRunner(binary),
    });
    try {
      await bundle1.transport.request("thread/start", { cwd, dynamicTools: [] });
    } finally {
      await bundle1.transport.close().catch(() => undefined);
    }

    expect(checkpoints.length).toBeGreaterThan(0);
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoints.at(-1)!.records, identity)).toBeNull();
    checkpoints.at(-1)!.restoreSessionDirectory(stateDir2);

    const bundle2 = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      stateDirectory: stateDir2,
      runnerBinary: binary,
      runnerArtifact: artifact,
      codexCommand: fakeCodex,
      codexArgs: ["--state-file", join(root, "codex-delivered-2.json")],
      prpIdentity: identity,
      controlPlaneRegistration: async (core) => {
        await core.start();
        return { connectUrl: core.connectUrl, release: () => core.stop() };
      },
      runnerProcessLauncher: () => {
        throw new Error("runner must not launch on delivered template conflict");
      },
    });
    try {
      await expect(bundle2.transport.request("thread/start", { cwd, dynamicTools: [] })).rejects.toThrow(
        "Durable PRP run attachment template conflicts.",
      );
    } finally {
      await bundle2.transport.close().catch(() => undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
