import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { QUALIFIED_ACPX_PROFILES } from "../drivers/acpx/qualified-profiles.js";
import { createCapabilityRunnerdCodexTransport, readRunnerdArtifactBinding } from "./runnerd-codex-transport.js";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import { defaultCapabilityRunnerdBinary } from "../../test/support/runnerd-transport.js";

const sha = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

it("recovers a prepared ACPX launch on a fresh controller with the policy its descriptor omits", async () => {
  // An ACPX descriptor carries neither the conversation mode nor the collaboration-instruction flag. The environment
  // hashes the whole requirements digest into the configuration ID it saved, so a fresh controller that rebuilt those
  // fields from the descriptor would send a recovered launch whose ID no longer matches ("Recovered launch changed").
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-acpx-prepared-recovery-")));
  const binary = defaultCapabilityRunnerdBinary();
  const sidecar = resolve(import.meta.dirname, "../../runner/target/debug/fake-acpx-sidecar");
  const wrapper = join(root, "sidecar"), script = join(root, "sidecar-entry");
  const journal = join(root, "calls"), fault = join(root, "fault"), background = join(root, "background");
  await mkdir(join(root, "acpx"), { mode: 0o700 });
  await writeFile(script, "qualified fixture entry");
  await writeFile(background, "");
  await writeFile(wrapper, `#!/bin/sh\nexec ${quote(sidecar)} --mode source-reconcile --profile-digest ${quote(QUALIFIED_ACPX_PROFILES.claude.commandDigest)} --journal ${quote(journal)} --source-fault ${quote(fault)} --background-tasks ${quote(background)} --spawn-owned-child\n`, { mode: 0o700 });
  const environmentConfigurationId = (requirements: RunnerProviderLaunchRequirements) =>
    `environment-${createHash("sha256").update(runnerLaunchRequirementsDigest(requirements)).digest("hex")}`;
  const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements, recovery?: PreparedRunnerProviderLaunch) => {
    if (recovery) {
      if (recovery.configurationId !== environmentConfigurationId(requirements)) throw new Error("Recovered launch changed");
      return recovery;
    }
    return {
      configurationId: environmentConfigurationId(requirements),
      requirementsDigest: runnerLaunchRequirementsDigest(requirements),
      provider: createRunnerProviderLaunch(requirements, { options: {}, root, cwd: root, codexHome: root, codexCommand: "",
        providerNodeCommand: wrapper, opencodeProxyPath: "", acpxSidecarPath: script }),
    };
  });
  const registered = new WeakSet<object>();
  const runnerPids = new Set<number>();
  const create = () => createCapabilityRunnerdCodexTransport({
    provider: "acpx", acpxAgent: "claude", runnerBinary: binary, stateDirectory: root,
    runnerArtifact: readRunnerdArtifactBinding(binary),
    prpIdentity: { runnerInstanceId: "runner-acpx-prepared", environmentLeaseId: "lease-acpx-prepared", runId: "run-acpx-prepared",
      normalizedSessionId: "session-acpx-prepared", turnId: "turn-acpx-prepared", itemId: "item-acpx-prepared" },
    prepareLaunch,
    controlPlaneRegistration: async authority => {
      if (!registered.has(authority)) {
        await authority.start();
        registered.add(authority);
      }
      return { release: vi.fn(), checkpoint: vi.fn() };
    },
    runnerProcessLauncher: spec => {
      const stderr = openSync(join(root, "native.stderr"), "a", 0o600);
      const child = spawn(binary, [...spec.args, "--acpx-launch-authority-digest", sha("fixture authority"),
        "--acpx-sidecar-command", wrapper, "--acpx-sidecar-command-sha256", sha(execFileSync("cat", [wrapper])),
        "--acpx-sidecar-script", script, "--acpx-sidecar-script-sha256", sha("qualified fixture entry")],
        { env: { PATH: process.env.PATH, HOME: root, ...spec.environment }, stdio: ["ignore", "ignore", stderr], detached: true });
      closeSync(stderr);
      if (child.pid) runnerPids.add(child.pid);
      return { child, completion: new Promise((done, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => done({ code, signal, stdout: "", stderr: "" }));
      }) };
    },
  });

  const initial = create();
  try {
    const opened = await initial.transport.request("thread/start", {
      cwd: root, model: "explicit-source-model", approvalPolicy: "never",
      baseInstructions: "Follow the assigned instructions.", dynamicTools: [],
      conversationMode: "prepared", config: { include_collaboration_mode_instructions: false },
    });
    const original = prepareLaunch.mock.calls[0]![0];
    expect(original).toMatchObject({ provider: "acpx", preparedConversation: true, includeCollaborationModeInstructions: false });
    expect(prepareLaunch.mock.calls[0]![1]).toBeUndefined();
    await initial.transport.close();

    // A fresh server container restores control-plane-state.json without the controller-local launch-preparation.json.
    await rm(join(root, "launch-preparation.json"));
    prepareLaunch.mockClear();
    const recovered = create();
    try {
      await recovered.transport.request("thread/read", { threadId: (opened.thread as { id: string }).id });
      expect(prepareLaunch).toHaveBeenCalledTimes(1);
      const [requirements, recovery] = prepareLaunch.mock.calls[0]!;
      expect(recovery).toMatchObject({ configurationId: environmentConfigurationId(original) });
      expect(runnerLaunchRequirementsDigest(requirements)).toBe(runnerLaunchRequirementsDigest(original));
    } finally {
      await recovered.transport.close().catch(() => undefined);
    }
  } finally {
    await initial.transport.close().catch(() => undefined);
    for (const pid of runnerPids) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
    }
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
