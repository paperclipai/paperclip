import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import type { NativeExecutionInput } from "../contracts/native-execution.js";
import { QUALIFIED_ACPX_PROFILES } from "../drivers/acpx/qualified-profiles.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-app-server-driver.js";
import { createNativeSessionBackend } from "../index.js";
import type { RunnerProcessLaunchSpec } from "../control-plane/durable-prp-control-plane.js";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest,
  type RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport, defaultCapabilityRunnerdBinary } from "./runnerd-codex-transport.js";

const fakeCodex = resolve(import.meta.dirname, "../../runner/target/debug/fake-codex-app-server");
const identity = { runnerInstanceId: "runner-ticket", environmentLeaseId: "lease-ticket", runId: "run",
  normalizedSessionId: "session", turnId: "turn-ticket", itemId: "item-ticket" };
const sessionIdentity = { runId: "run", sessionId: "session", companyId: "company", issueId: "issue", agentId: "agent" };
const STAGING_MS = 75_000;

function execution(): NativeExecutionInput {
  return {
    schema: "paperclip.native-execution-input.v1",
    binding: { companyId: "company", runId: "run", issueId: "issue", agentId: "agent", executionWorkspaceId: "workspace" },
    task: { identifier: "PAP-1", title: "Slow staging", description: null, prompt: "Complete the task.", workMode: "standard" },
    workspace: { cwd: "/controller/workspace", repoUrl: null, repoRef: null, branchName: null },
    session: { normalizedSessionId: "session", driverKind: "codex_app_server", protocolVersion: 1,
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
    provider: { kind: "codex", model: null, approvalPolicy: "never" },
    completionContract: { id: "contract", sha256: "sha256", schemaVersion: "1",
      contract: { revision: "revision", objective: "Complete the task.", criteria: [{ id: "objective", requirement: "Complete the task." }] } },
    interactionResponses: [], credentialBindings: [],
  };
}

afterEach(() => { vi.restoreAllMocks(); });

it("authenticates a runner whose remote staging outlasts the bootstrap ticket lifetime", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-ticket-refresh-"));
  const cwd = join(root, "vm", "workspace");
  await mkdir(cwd, { recursive: true });
  const binary = defaultCapabilityRunnerdBinary();
  const runnerArtifact = { version: "0.3.0", digest: `sha256:${createHash("sha256").update(await readFile(binary)).digest("hex")}` };
  const prepareLaunch = vi.fn(async (requirements: RunnerProviderLaunchRequirements) => ({
    configurationId: `plugin-${requirements.identity.runId}`, requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider: createRunnerProviderLaunch(requirements, { options: { codexArgs: ["--state-file", join(root, "fake-codex-state.json")] },
      root, cwd, codexHome: join(root, "guest-codex-home"), codexCommand: fakeCodex,
      providerNodeCommand: process.execPath, opencodeProxyPath: "", acpxSidecarPath: "" }) }));
  const realNow = Date.now.bind(Date);
  let skewMs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs);
  const registered = new WeakSet<object>();
  const backend = createNativeSessionBackend(execution(), {
    runnerInstanceId: identity.runnerInstanceId, environment: {}, workingDirectoryAuthority: "runner_prepared_launch",
    codexTransportFactory: () => createCapabilityRunnerdCodexTransport({
      provider: "codex", stateDirectory: join(root, "state"), runnerArtifact, prepareLaunch, prpIdentity: identity,
      externallySandboxed: true,
      controlPlaneRegistration: async controlPlane => {
        if (!registered.has(controlPlane)) { await controlPlane.start(); registered.add(controlPlane); }
        return { release: () => undefined };
      },
      runnerProcessLauncher: (spec: RunnerProcessLaunchSpec) => {
        let kill: (signal?: NodeJS.Signals | number) => boolean = () => false;
        const child = { pid: undefined as number | undefined, exitCode: null, signalCode: null,
          kill: (signal?: NodeJS.Signals | number) => kill(signal) };
        const completion = (async () => {
          skewMs += STAGING_MS;
          const ticket = spec.refreshBootstrapTicket
            ? await spec.refreshBootstrapTicket()
            : spec.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET;
          const runner = spawn(binary, [...spec.args], {
            env: { ...spec.environment, PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: ticket }, stdio: "ignore" });
          child.pid = runner.pid;
          kill = signal => runner.kill(signal);
          return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
            (resolveExit, reject) => {
              runner.once("error", reject);
              runner.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
            });
        })();
        return { child: child as never, completion };
      },
    }).transport,
  });
  try {
    const session = await backend.openSession({ identity: sessionIdentity, workingDirectory: cwd });
    expect((await session.snapshot()).workingDirectory).toBe(cwd);
    await session.close({ reason: "test complete" });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 45_000);

async function prepareFakePiSidecar(root: string): Promise<{
  providerNode: string;
  providerNodeSha256: string;
  sidecarPath: string;
  sidecarSha256: string;
}> {
  const providerNode = process.platform === "linux" ? join(root, "node") : process.execPath;
  if (process.platform === "linux") {
    await cp(process.execPath, providerNode, { dereference: true });
    await chmod(providerNode, 0o500);
  }
  const cliRoot = join(root, "dist/cli");
  await mkdir(cliRoot, { recursive: true, mode: 0o700 });
  const sidecarPath = join(cliRoot, "acpx-runtime-sidecar.cjs");
  const journal = join(root, "commands.ndjson");
  const fixture = await readFile(fileURLToPath(new URL("./fixtures/fake-pi-warm-sidecar.cjs", import.meta.url)), "utf8");
  await writeFile(
    sidecarPath,
    fixture.replace("/* fixture-config */ null", JSON.stringify({
      journal,
      resumeDelayMs: 0,
      commandDigest: QUALIFIED_ACPX_PROFILES.pi.commandDigest,
    })),
    { mode: 0o600 },
  );
  const digest = (path: string) => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  return {
    providerNode,
    providerNodeSha256: digest(providerNode),
    sidecarPath,
    sidecarSha256: digest(sidecarPath),
  };
}

function createRunningClockAdvancer() {
  const realNow = Date.now.bind(Date);
  const realSetInterval = globalThis.setInterval.bind(globalThis);
  const tickers = new Set<() => void>();
  let skewMs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs);
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const tick = () => fn(...args);
    if (delay === 1_000) tickers.add(tick);
    const handle = realSetInterval(fn, delay, ...args);
    const origUnref = handle.unref?.bind(handle);
    if (origUnref) handle.unref = () => origUnref();
    return handle;
  }) as typeof setInterval);
  const advanceRunningTime = async (totalMs: number) => {
    const stepMs = 4_000;
    let remaining = totalMs;
    while (remaining > 0) {
      const step = Math.min(stepMs, remaining);
      skewMs += step;
      remaining -= step;
      for (const tick of tickers) tick();
      await new Promise(resolveWait => setTimeout(resolveWait, 5));
    }
  };
  return { advanceRunningTime };
}

it("gives a cold ACPX Pi start its full admission deadline after slow remote staging", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-cold-admission-stage-"));
  const binary = defaultCapabilityRunnerdBinary();
  const { providerNode, providerNodeSha256, sidecarPath, sidecarSha256 } = await prepareFakePiSidecar(root);
  const { advanceRunningTime } = createRunningClockAdvancer();
  const registered = new WeakSet<object>();
  let markProcessStarted!: () => void;
  const processStarted = new Promise<void>(resolveReady => { markProcessStarted = resolveReady; });
  const bundle = createCapabilityRunnerdCodexTransport({
    provider: "acpx",
    acpxAgent: "pi",
    piThinkingLevel: "low",
    acpxPermissionMode: "deny-all",
    runnerBinary: binary,
    stateDirectory: root,
    runnerFilesystemRoot: root,
    providerNodeCommand: providerNode,
    providerNodeCommandSha256: providerNodeSha256,
    acpxSidecarPath: sidecarPath,
    acpxSidecarSha256: sidecarSha256,
    providerPackAuthorityDigest: `sha256:${"d".repeat(64)}`,
    environment: { PATH: "/usr/bin:/bin" },
    controlPlaneRegistration: async controlPlane => {
      if (!registered.has(controlPlane)) {
        await controlPlane.start();
        registered.add(controlPlane);
      }
      return {
        ready: async () => { await processStarted; },
        release: () => undefined,
      };
    },
    runnerProcessLauncher: (spec: RunnerProcessLaunchSpec) => {
      let kill: (signal?: NodeJS.Signals | number) => boolean = () => false;
      const child = {
        pid: undefined as number | undefined,
        exitCode: null,
        signalCode: null,
        kill: (signal?: NodeJS.Signals | number) => kill(signal),
      };
      const completion = (async () => {
        await advanceRunningTime(STAGING_MS);
        const ticket = spec.refreshBootstrapTicket
          ? await spec.refreshBootstrapTicket()
          : spec.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET;
        markProcessStarted();
        const runner = spawn(binary, [...spec.args], {
          env: { ...spec.environment, PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: ticket },
          stdio: "ignore",
        });
        child.pid = runner.pid;
        kill = signal => runner.kill(signal);
        return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
          (resolveExit, reject) => {
            runner.once("error", reject);
            runner.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
          },
        );
      })();
      return { child: child as never, completion };
    },
  });
  try {
    await bundle.transport.request("initialize", {});
    const started = await bundle.transport.request("thread/start", {
      cwd: root,
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      dynamicTools: codexSemanticToolSpecs(),
      completionContract: { revision: "cold-pi-stage-contract", criterionIds: [] },
    });
    expect(started).toMatchObject({ thread: { id: expect.any(String) } });
  } finally {
    await bundle.transport.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("gives a cold ACPX Pi recovery respawn its full admission deadline after slow remote staging", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-cold-resume-stage-"));
  const binary = defaultCapabilityRunnerdBinary();
  const { providerNode, providerNodeSha256, sidecarPath, sidecarSha256 } = await prepareFakePiSidecar(root);
  const prpIdentity = {
    runnerInstanceId: "runner-pi-resume",
    environmentLeaseId: "lease-pi-resume",
    runId: "run-pi-resume",
    normalizedSessionId: "session-pi-resume",
    turnId: "turn-pi-resume",
    itemId: "item-pi-resume",
  };
  const sharedOptions = {
    provider: "acpx" as const,
    acpxAgent: "pi" as const,
    piThinkingLevel: "low" as const,
    acpxPermissionMode: "deny-all" as const,
    runnerBinary: binary,
    stateDirectory: root,
    runnerFilesystemRoot: root,
    providerNodeCommand: providerNode,
    providerNodeCommandSha256: providerNodeSha256,
    acpxSidecarPath: sidecarPath,
    acpxSidecarSha256: sidecarSha256,
    providerPackAuthorityDigest: `sha256:${"d".repeat(64)}`,
    lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
    prpIdentity,
    environment: { PATH: "/usr/bin:/bin" },
  };
  const first = createCapabilityRunnerdCodexTransport(sharedOptions);
  let openedThread!: { id: string; sessionId: string };
  try {
    await first.transport.request("initialize", {});
    const started = await first.transport.request("thread/start", {
      cwd: root,
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      dynamicTools: codexSemanticToolSpecs(),
      completionContract: { revision: "cold-pi-resume-contract", criterionIds: [] },
    });
    openedThread = started.thread as { id: string; sessionId: string };
  } finally {
    await first.transport.close().catch(() => undefined);
  }

  const { advanceRunningTime } = createRunningClockAdvancer();
  const registered = new WeakSet<object>();
  let markProcessStarted!: () => void;
  const processStarted = new Promise<void>(resolveReady => { markProcessStarted = resolveReady; });
  const readRunnerState = async () => JSON.parse(await readFile(join(root, "runner", "runner-state.json"), "utf8"));
  const archiveExternalRunnerState = async (request: { archiveKey: string }) => {
    const state = await readRunnerState();
    const directory = join(root, "authority-epochs", request.archiveKey);
    await mkdir(directory, { recursive: true });
    await rename(join(root, "runner", "runner-state.json"), join(directory, "runner-state.json"));
    return state;
  };
  const resumed = createCapabilityRunnerdCodexTransport({
    ...sharedOptions,
    prpIdentity: {
      ...prpIdentity,
      runId: "run-pi-resume-2",
      turnId: "turn-pi-resume-2",
      itemId: "item-pi-resume-2",
    },
    resumeProviderSession: {
      driverSessionId: openedThread.id,
      providerSessionId: openedThread.sessionId,
    },
    readRunnerState,
    prepareExternalRunnerState: async () => undefined,
    archiveExternalRunnerState,
    controlPlaneRegistration: async controlPlane => {
      if (!registered.has(controlPlane)) {
        await controlPlane.start();
        registered.add(controlPlane);
      }
      return {
        ready: async () => { await processStarted; },
        release: () => undefined,
      };
    },
    runnerProcessLauncher: (spec: RunnerProcessLaunchSpec) => {
      let kill: (signal?: NodeJS.Signals | number) => boolean = () => false;
      const child = {
        pid: undefined as number | undefined,
        exitCode: null,
        signalCode: null,
        kill: (signal?: NodeJS.Signals | number) => kill(signal),
      };
      const completion = (async () => {
        await advanceRunningTime(STAGING_MS);
        const ticket = spec.refreshBootstrapTicket
          ? await spec.refreshBootstrapTicket()
          : spec.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET;
        markProcessStarted();
        const runner = spawn(binary, [...spec.args], {
          env: { ...spec.environment, PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: ticket },
          stdio: "ignore",
        });
        child.pid = runner.pid;
        kill = signal => runner.kill(signal);
        return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
          (resolveExit, reject) => {
            runner.once("error", reject);
            runner.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
          },
        );
      })();
      return { child: child as never, completion };
    },
  });
  try {
    await resumed.transport.request("initialize", {});
    const read = await resumed.transport.request("thread/read", {});
    expect(read.thread).toMatchObject({ id: openedThread.id, sessionId: openedThread.sessionId });
    expect(resumed.evidence().runnerExited).toBe(false);
  } finally {
    await resumed.transport.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
