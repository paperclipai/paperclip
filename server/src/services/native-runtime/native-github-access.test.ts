import { afterEach, expect, it, vi } from "vitest";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile, access } from "node:fs/promises";
import { promisify } from "node:util";
import type { CommandManagedDuplexChannel, CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { DuplexObservabilityRecorder } from "@paperclipai/adapter-utils/duplex-observability";
import { startAdapterExecutionTargetPaperclipBridge } from "@paperclipai/adapter-utils/execution-target";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createNativeGitHubAccess, type NativeGitHubAccess } from "./native-github-access.js";
import { OpenCodeServerDriver } from "@paperclipai/paperclip-runner";
import { createCapabilityRunnerdProviderEnvironment } from "@paperclipai/paperclip-runner/live";
const scope = { companyId: "company-a", agentId: "agent-a", issueId: "task-a" };
const run = (runId: string) => ({ ...scope, runId });
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function localDuplexChannel(command: readonly string[], cwd: string): CommandManagedDuplexChannel {
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const buffered: Buffer[] = [];
  let dataListener: ((chunk: Uint8Array) => void) | undefined;
  let exitListener: ((exit: { exitCode: number | null }) => void) | undefined;
  let exit: { exitCode: number | null } | undefined;
  child.stdin.on("error", () => undefined);
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => dataListener ? dataListener(chunk) : buffered.push(chunk));
  const closed = new Promise<void>(resolve => child.once("close", code => {
    exit = { exitCode: code };
    exitListener?.(exit);
    resolve();
  }));
  return {
    write: data => { child.stdin.write(data); },
    onData: listener => { dataListener = listener; for (const chunk of buffered.splice(0)) listener(chunk); },
    onExit: listener => { exitListener = listener; if (exit) listener(exit); },
    stop: () => { child.kill(); },
    close: async () => { child.kill(); await closed; },
  };
}
async function broker(resolveCredentials = vi.fn(async (binding: ReturnType<typeof run>) => ({
  status: "available", env: { GH_TOKEN: `fixture-${binding.runId}` },
})), remote = false, bridgeUnavailable = false, onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>,
duplex?: { enabled?: boolean; capability: boolean; unavailable?: boolean; startupFailure?: "lost" | "unreachable"; fallbackUnavailable?: boolean; fileProbeFails?: boolean; recorder?: DuplexObservabilityRecorder },
placement: { root?: string; launcherKey?: string } = {}) {
  const root = placement.root ?? await mkdtemp(path.join(tmpdir(), "native-github-reuse-"));
  if (!placement.root) cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "real-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "gh"), `#!${process.execPath}\nprocess.stdout.write(process.env.GH_TOKEN || 'anonymous');`, { mode: 0o700 });
  const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async (input) => {
    const startedAt = new Date().toISOString();
    const child = promisify(execFile)(input.command, input.args ?? [], {
      cwd: input.cwd ?? root, env: { ...process.env, ...input.env }, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
    });
    child.child.stdin?.on("error", () => undefined);
    child.child.stdin?.end(input.stdin ?? "");
    const result = await child;
    return { ...result, exitCode: 0, signal: null, timedOut: false, pid: null, startedAt };
  });
  const openDuplexChannel = vi.fn<NonNullable<CommandManagedRuntimeRunner["openDuplexChannel"]>>(async input => {
    if (duplex?.unavailable) throw new Error("fixture channel unavailable");
    return localDuplexChannel(input.command, root);
  });
  const target = remote ? { kind: "remote" as const, transport: "sandbox" as const, providerKey: "test",
    remoteCwd: root, runner: { execute, ...(duplex ? { openDuplexChannel } : {}) }, streamRunLogs: false,
    ...(duplex ? { enableSandboxDuplexBridge: duplex.enabled, duplexObservabilityRecorder: duplex.recorder, effectiveCapabilities: {
      reusableLeases: true, nativeSyncIn: false, nativeSyncOut: false, persistentProcessSessions: false,
      independentControlCommands: true, incrementalSessionOutput: false, concurrentSyncOperations: false,
      duplexCommandStream: duplex.capability, runnerWebSocketIngress: false,
    } } : {}) } : null;
  const bridgeModes: (string | undefined)[] = [];
  const bridges: NonNullable<Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>>>[] = [];
  const result = await createNativeGitHubAccess({ scope, target, cwd: root,
    env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, PAPERCLIP_API_KEY: "old-run-api-key" }, resolveCredentials, onLog,
    launcherKey: placement.launcherKey },
    bridgeUnavailable ? async () => { throw new Error("fixture bridge unavailable"); } : async input => {
      if (duplex?.fallbackUnavailable && input.enableSandboxDuplexBridge === false) throw new Error("fixture fallback unavailable");
      const bridge = await startAdapterExecutionTargetPaperclipBridge(input);
      bridgeModes.push(bridge?.env.PAPERCLIP_API_BRIDGE_MODE);
      if (bridge) {
        vi.spyOn(bridge, "stop");
        bridges.push(bridge);
        if (duplex?.fileProbeFails && bridge.env.PAPERCLIP_API_BRIDGE_MODE === "queue_v1") {
          bridge.env.PAPERCLIP_API_KEY = "fixture-invalid-bridge-token";
        }
      }
      if (duplex?.startupFailure && bridge?.env.PAPERCLIP_API_BRIDGE_MODE === "http2_v1") {
        const channel = await openDuplexChannel.mock.results.at(-1)!.value;
        channel.stop();
        await vi.waitFor(() => expect(bridge.readRunDisposition?.().failed).toBe(true));
        if (duplex.startupFailure === "unreachable") {
          // A transport can stop serving before its control channel reports a loss.
          bridge.readRunDisposition = () => ({ failed: false, lossReason: null });
        }
      }
      return bridge;
    });
  cleanups.push(result.stop);
  return Object.assign(result, { root, resolveCredentials, execute, openDuplexChannel, bridgeModes, bridges });
}
function request(broker: NativeGitHubAccess, extra: RequestInit = {}, endpoint = "/runtime-tools/github/credentials") {
  return fetch(broker.env.PAPERCLIP_GITHUB_BROKER_URL + endpoint, {
    method: "POST", body: "{}", headers: { authorization: `Bearer ${broker.env.PAPERCLIP_GITHUB_BRIDGE_TOKEN}`, "content-type": "application/json" }, ...extra,
  });
}
it.each([false, true])("resolves managed GitHub credentials from OpenCode shell operations (runner projection: %s)", async throughRunner => {
  const b = await broker();
  const command = path.join(b.root, "fake-opencode-server.mjs");
  const fixture = new URL("../../../../packages/paperclip-runner/test/fixtures/fake-opencode-server.mjs", import.meta.url);
  await writeFile(command, await readFile(fixture), { mode: 0o700 });
  const source = { ...b.env, OPENROUTER_API_KEY: "fixture-provider-key", PAPERCLIP_API_KEY: "controller-must-not-cross" };
  const environment = throughRunner ? createCapabilityRunnerdProviderEnvironment({
    provider: "opencode",
    options: { environment: source, stateDirectory: b.root },
    identity: { runnerInstanceId: "runner-a", environmentLeaseId: "lease-a", runId: "a", normalizedSessionId: "github", turnId: "turn-a", itemId: "item-a" },
    codexHome: path.join(b.root, "codex-home"),
    runtimeContextPath: path.join(b.root, "context.json"),
    hasRuntimeContext: false,
  }) : source;
  const driver = new OpenCodeServerDriver({
    model: "openrouter/z-ai/glm-5.3", runtimeDirectory: b.root, command, environment,
  });
  const session = await driver.openSession({ runId: "a", normalizedSessionId: "github", workingDirectory: b.root });
  cleanups.push(() => session.close({ reason: "test complete" }));
  const operate = async () => {
    await session.startTurn({ message: { role: "user", text: "managed-github-operation" } });
    for await (const event of session.events()) {
      if (event.eventType === "turn.completed") break;
      if (event.eventType === "turn.failed") throw new Error("OpenCode fixture turn failed");
    }
    return JSON.parse(await readFile(path.join(b.root, "github", "data", "fake-github-operation.json"), "utf8"));
  };
  const releaseA = b.activate(run("a"));
  expect(await operate()).toMatchObject({ stdout: "fixture-a", error: null });
  releaseA();
  const releaseB = b.activate(run("b"));
  expect(await operate()).toMatchObject({ stdout: "fixture-b", error: null });
  releaseB();
  expect(await operate()).toMatchObject({ stdout: "anonymous", error: null });
  expect(b.resolveCredentials.mock.calls.map(([binding]) => binding.runId)).toEqual(["a", "b"]);
  const childEnvironment = JSON.parse(await readFile(path.join(b.root, "github", "data", "fake-environment.json"), "utf8"));
  expect(childEnvironment.keys).not.toContain("PAPERCLIP_API_KEY");
  expect(childEnvironment.githubTokenPresent).toBe(false);
}, 30000);
it("uses the selected duplex transport across credential rotation without file polling", async () => {
  const recorder = { recordSpan: vi.fn(), incrementCounter: vi.fn(), emitEvent: vi.fn() };
  const b = await broker(undefined, true, false, undefined, { enabled: true, capability: true, recorder });
  expect(b.bridgeModes).toEqual(["http2_v1"]);
  expect(b.openDuplexChannel).toHaveBeenCalledOnce();
  expect(recorder.recordSpan).toHaveBeenCalledWith(expect.objectContaining({ name: "sandbox.duplex.channel_open", dimensions: {
    provider: "other", transport: "http2", outcome: "ok",
  } }));
  const commandsAfterStartup = b.execute.mock.calls.length;
  expect((await request(b)).status).toBe(403);
  const releaseA = b.activate(run("a"));
  expect(await (await request(b)).json()).toMatchObject({ env: { GH_TOKEN: "fixture-a" } });
  releaseA();
  expect((await request(b)).status).toBe(403);
  const releaseB = b.activate(run("b"));
  releaseA();
  expect(await (await request(b)).json()).toMatchObject({ env: { GH_TOKEN: "fixture-b" } });
  expect(b.resolveCredentials.mock.calls.map(([binding]) => binding.runId)).toEqual(["a", "b"]);
  expect(recorder.recordSpan).toHaveBeenCalledWith(expect.objectContaining({ name: "sandbox.duplex.request" }));
  expect(recorder.emitEvent).not.toHaveBeenCalledWith(expect.objectContaining({ dimensions: expect.objectContaining({ transport: "file" }) }));
  expect(b.execute.mock.calls).toHaveLength(commandsAfterStartup);
  releaseB();
  await b.stop();
  expect(() => b.activate(run("c"))).toThrow("closed");
});
it("marks a lost HTTP/2 bridge unavailable before the next warm admission", async () => {
  const b = await broker(undefined, true, false, undefined, { enabled: true, capability: true });
  const release = b.activate(run("a"));
  expect((await request(b)).status).toBe(200);
  release();
  expect(b.ready).toBe(true);
  const channel = await b.openDuplexChannel.mock.results[0]!.value;
  channel.stop();
  await vi.waitFor(() => expect(b.ready).toBe(false), { timeout: 2000 });
});
it.each(["lost", "unreachable"] as const)("recovers a %s GitHub bridge after its greeting before starting managed commands", async startupFailure => {
  const b = await broker(undefined, true, false, undefined, { enabled: true, capability: true, startupFailure });
  expect(b.bridgeModes).toEqual(["http2_v1", "queue_v1"]);
  expect(b.ready).toBe(true);
  expect(b.resolveCredentials).not.toHaveBeenCalled();
  const release = b.activate(run("recovered"));
  const result = await promisify(execFile)(path.join(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, "gh"), [], {
    env: { ...process.env, ...b.env, GH_TOKEN: "ambient-must-not-leak" },
    timeout: 15_000,
  });
  expect(result.stdout).toBe("fixture-recovered");
  expect(result.stderr).toBe("Paperclip: GitHub ignored caller-set GH_TOKEN; managed git and gh use only the GitHub connection's credential.\n");
  expect(b.resolveCredentials.mock.calls.map(([binding]) => binding.runId)).toEqual(["recovered"]);
  release();
}, 30_000);
it("keeps host credentials isolated when neither GitHub startup transport works", async () => {
  const b = await broker(undefined, true, false, undefined, {
    enabled: true, capability: true, startupFailure: "lost", fallbackUnavailable: true,
  });
  expect(b.ready).toBe(false);
  expect(b.openDuplexChannel).toHaveBeenCalledOnce();
  expect(b.env.PAPERCLIP_GITHUB_BROKER_TOKEN).toBe("");
  b.activate(run("unavailable"));
  const result = await promisify(execFile)(path.join(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, "gh"), [], {
    env: { ...process.env, ...b.env, GH_TOKEN: "ambient-must-not-leak" },
  });
  expect(result.stdout).toBe("anonymous");
  expect(b.resolveCredentials).not.toHaveBeenCalled();
});
it.each([false, true])("stops failed file-bridge startup before returning anonymous launchers (HTTP/2 fallback: %s)", async fallback => {
  const b = await broker(undefined, true, false, undefined, {
    enabled: fallback, capability: true, ...(fallback ? { startupFailure: "lost" as const } : {}), fileProbeFails: true,
  });
  const failedBridge = b.bridges.at(-1)!;
  expect(b.ready).toBe(false);
  expect(b.env.PAPERCLIP_GITHUB_BROKER_TOKEN).toBe("");
  expect(failedBridge.stop).toHaveBeenCalledOnce();
  await expect(fetch(failedBridge.env.PAPERCLIP_API_URL, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  const commandsAfterStartup = b.execute.mock.calls.length;
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(b.execute.mock.calls).toHaveLength(commandsAfterStartup);
  expect(b.resolveCredentials).not.toHaveBeenCalled();
  await b.stop();
  expect(failedBridge.stop).toHaveBeenCalledOnce();
});
it("closes a healthy HTTP/2 bridge without reporting a lost active run", async () => {
  const onLog = vi.fn(async (_stream: "stdout" | "stderr", _chunk: string) => undefined);
  const b = await broker(undefined, true, false, onLog, { enabled: true, capability: true });
  const release = b.activate(run("a"));
  expect((await request(b)).status).toBe(200);
  release();
  await b.stop();
  expect(b.ready).toBe(false);
  expect(onLog.mock.calls.filter(([, chunk]) => chunk.includes("channel lost"))).toEqual([]);
});
it.each([
  { enabled: false, capability: true, unavailable: false, opens: 0 },
  { enabled: undefined, capability: true, unavailable: false, opens: 0 },
  { enabled: true, capability: false, unavailable: false, opens: 0 },
  { enabled: true, capability: true, unavailable: true, opens: 1 },
])("retains authorized file fallback with duplex settings %j", async options => {
  const b = await broker(undefined, true, false, undefined, options);
  expect(b.bridgeModes).toEqual(["queue_v1"]);
  expect(b.openDuplexChannel).toHaveBeenCalledTimes(options.opens);
  const release = b.activate(run("fallback"));
  expect(await (await request(b)).json()).toMatchObject({ env: { GH_TOKEN: "fixture-fallback" } });
  release();
  expect((await request(b)).status).toBe(403);
});
it.each([false, true])("keeps one live parent and its original launcher environment across two authorized runs (callback bridge: %s)", async (remote) => {
  const b = await broker(undefined, remote);
  const parent = spawn(process.execPath, ["-e", `
    const {execFile}=require('node:child_process');
    require('node:readline').createInterface({input:process.stdin}).on('line', () => {
      execFile('gh', [], (error, stdout, stderr) => console.log(JSON.stringify({pid:process.pid, value:stdout, error:error?.message, stderr})));
    });
  `], { env: { ...process.env, ...b.env, PAPERCLIP_API_KEY: "stale-api-key" }, stdio: ["pipe", "pipe", "pipe"] });
  cleanups.push(async () => { const exited = new Promise<void>(resolve => parent.once("exit", () => resolve())); parent.kill(); await exited; });
  const lines = createInterface({ input: parent.stdout });
  const operation = () => new Promise<{ pid: number; value: string; stderr: string }>(resolve => {
    lines.once("line", line => resolve(JSON.parse(line))); parent.stdin.write("run\n");
  });
  expect((await request(b)).status).toBe(403);
  const releaseA = b.activate(run("run-a"));
  const a = await operation();
  expect(a.value).toBe("fixture-run-a");
  releaseA();
  expect((await operation()).value).toBe("anonymous");
  const releaseB = b.activate(run("run-b"));
  releaseA(); // A's delayed cleanup cannot revoke B.
  const second = await operation();
  expect(second.value).toBe("fixture-run-b");
  expect(second.pid).toBe(a.pid);
  expect(b.resolveCredentials.mock.calls.map(([binding]) => binding.runId)).toEqual(["run-a", "run-b"]);
  expect(await readFile(path.join(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, "gh"), "utf8")).not.toContain(b.env.PAPERCLIP_GITHUB_BROKER_TOKEN);
  releaseB(); await b.stop();
  await expect(access(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR)).rejects.toThrow();
}, 45_000);
function liveParent(env: Record<string, string>) {
  const parent = spawn(process.execPath, ["-e", `
    const {execFile}=require('node:child_process');
    require('node:readline').createInterface({input:process.stdin}).on('line', () => {
      execFile('gh', [], (error, stdout, stderr) => console.log(JSON.stringify({pid:process.pid, value:stdout, error:error?.message, stderr})));
    });
  `], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  cleanups.push(async () => { const exited = new Promise<void>(resolve => parent.once("exit", () => resolve())); parent.kill(); await exited; });
  const lines = createInterface({ input: parent.stdout });
  return () => new Promise<{ pid: number; value: string; stderr: string }>(resolve => {
    lines.once("line", line => resolve(JSON.parse(line))); parent.stdin.write("run\n");
  });
}
it("re-arms a live sandbox provider's launchers after its controller restarts", async () => {
  const remote = true;
  const root = await mkdtemp(path.join(tmpdir(), "native-github-restart-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const before = await broker(undefined, remote, false, undefined, undefined, { root, launcherKey: "session-a" });
  const operation = liveParent(before.env);
  const releaseBefore = before.activate(run("run-a"));
  const first = await operation();
  expect(first.value).toBe("fixture-run-a");
  releaseBefore();
  await before.stop({ preserveLaunchers: true });
  const launchers = before.env.PAPERCLIP_GITHUB_LAUNCHER_DIR;
  await access(path.join(launchers, "gh"));
  const after = await broker(vi.fn(async (binding: ReturnType<typeof run>) => ({
    status: "available", env: { GH_TOKEN: `adopted-${binding.runId}` },
  })), remote, false, undefined, undefined, { root, launcherKey: "session-a" });
  expect(after.env.PAPERCLIP_GITHUB_LAUNCHER_DIR).toBe(launchers);
  expect(after.env.PAPERCLIP_GITHUB_BROKER_TOKEN).not.toBe(before.env.PAPERCLIP_GITHUB_BROKER_TOKEN);
  const releaseAfter = after.activate(run("run-a"));
  const adopted = await operation();
  expect(adopted).toMatchObject({ pid: first.pid, value: "adopted-run-a", stderr: "" });
  expect(await readFile(path.join(launchers, "gh"), "utf8")).not.toContain(after.env.PAPERCLIP_GITHUB_BROKER_TOKEN);
  expect((await stat(path.join(launchers, "broker.json"))).mode & 0o777).toBe(0o600);
  releaseAfter();
  await after.stop();
  await expect(access(launchers)).rejects.toThrow();
}, 45_000);
it("keeps launchers a successor re-armed when a superseded access stops", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-successor-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const superseded = await broker(undefined, true, false, undefined, undefined, { root, launcherKey: "session-a" });
  const successor = await broker(vi.fn(async () => ({ status: "available", env: { GH_TOKEN: "successor" } })),
    true, false, undefined, undefined, { root, launcherKey: "session-a" });
  const operation = liveParent(superseded.env);
  await superseded.stop();
  successor.activate(run("run-b"));
  expect(await operation()).toMatchObject({ value: "successor", stderr: "" });
  const other = await broker(undefined, true, false, undefined, undefined, { root, launcherKey: "session-b" });
  expect(other.env.PAPERCLIP_GITHUB_LAUNCHER_DIR).not.toBe(successor.env.PAPERCLIP_GITHUB_LAUNCHER_DIR);
});
it("keeps a previous-release provider running without managed GitHub after the cutover restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-cutover-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const previous = await broker(undefined, true, false, undefined, undefined, { root });
  const operation = liveParent(previous.env);
  const releasePrevious = previous.activate(run("run-a"));
  expect((await operation()).value).toBe("fixture-run-a");
  releasePrevious();
  await previous.stop();
  await expect(access(previous.env.PAPERCLIP_GITHUB_LAUNCHER_DIR)).rejects.toThrow();
  const current = await broker(undefined, true, false, undefined, undefined, { root, launcherKey: "session-a" });
  expect(current.env.PAPERCLIP_GITHUB_LAUNCHER_DIR).not.toBe(previous.env.PAPERCLIP_GITHUB_LAUNCHER_DIR);
  current.activate(run("run-a"));
  expect(await operation()).toMatchObject({ value: "anonymous", stderr: "" });
  expect(current.resolveCredentials).not.toHaveBeenCalled();
  await expect(liveParent(current.env)()).resolves.toMatchObject({ value: "fixture-run-a" });
}, 45_000);
it("tells a local provider adopted after a restart that managed GitHub is unavailable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-local-restart-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const before = await broker(undefined, false, false, undefined, undefined, { root, launcherKey: "session-a" });
  const operation = liveParent(before.env);
  const releaseBefore = before.activate(run("run-a"));
  expect((await operation()).value).toBe("fixture-run-a");
  releaseBefore();
  await before.stop({ preserveLaunchers: true });
  const after = await broker(undefined, false, false, undefined, undefined, { root, launcherKey: "session-a" });
  after.activate(run("run-a"));
  const adopted = await operation();
  expect(adopted.value).toBe("anonymous");
  expect(adopted.stderr).toMatch(/^Paperclip: GitHub (broker_transport_unavailable|capability_rejected|broker_response_unavailable); continuing without managed credentials\.\n$/);
  expect(after.resolveCredentials).not.toHaveBeenCalled();
}, 45_000);
it("keeps the broker capability out of local launcher files", async () => {
  const b = await broker(undefined, false, false, undefined, undefined, { launcherKey: "session-a" });
  const files = await readdir(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, { recursive: true });
  expect(files).not.toContain("broker.json");
  for (const file of files) {
    const target = path.join(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, file);
    if ((await stat(target)).isFile()) expect(await readFile(target, "utf8")).not.toContain(b.env.PAPERCLIP_GITHUB_BROKER_TOKEN);
  }
  b.activate(run("local"));
  expect(await liveParent(b.env)()).toMatchObject({ value: "fixture-local", stderr: "" });
});
it("rejects other scopes, concurrent bindings, browser requests and forged authority", async () => {
  const b = await broker();
  for (const field of ["companyId", "agentId", "issueId"] as const) {
    expect(() => b.activate({ ...run("a"), [field]: "other" })).toThrow("scope mismatch");
  }
  const release = b.activate(run("a"));
  expect(() => b.activate(run("b"))).toThrow("busy");
  const rejectedHeaders: Record<string, string>[] = [{ authorization: "Bearer wrong" }, { authorization: "é".repeat(71) },
    { authorization: `Bearer ${b.env.PAPERCLIP_GITHUB_BRIDGE_TOKEN}`, origin: "https://browser.test" }];
  for (const headers of rejectedHeaders) {
    expect((await request(b, { headers })).status).toBe(403);
  }
  expect((await request(b, {}, "/api/companies")).status).toBe(404);
  expect((await request(b, { method: "GET", body: undefined })).status).toBe(404);
  const response = await request(b, { body: JSON.stringify({ runId: "b", responsibleUserId: "other" }) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(b.resolveCredentials).toHaveBeenCalledExactlyOnceWith(run("a"));
  release(); await b.stop();
  expect(() => b.activate(run("b"))).toThrow("closed");
});
it("does not release an in-flight credential after its run has been replaced", async () => {
  let complete!: (value: { status: string; env: { GH_TOKEN: string } }) => void;
  const resolver = vi.fn(() => new Promise<{ status: string; env: { GH_TOKEN: string } }>(resolve => { complete = resolve; }));
  const b = await broker(resolver);
  const release = b.activate(run("a"));
  const pending = request(b);
  await vi.waitFor(() => expect(resolver).toHaveBeenCalledOnce());
  release(); b.activate(run("b"));
  complete({ status: "available", env: { GH_TOKEN: "must-not-escape" } });
  const response = await pending;
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("must-not-escape");
});
it.each([403, 409, 500])("preserves denial/steering without leaking errors (%s)", async (status) => {
  const b = await broker(vi.fn(async () => { throw Object.assign(new Error("secret-value"), { status }); }));
  b.activate(run("a"));
  const response = await request(b);
  expect(response.status).toBe(status === 500 ? 503 : status);
  expect(await response.text()).not.toContain("secret-value");
});

it.each([false, true])("keeps anonymous launchers usable when the remote broker cannot start (logging fails: %s)", async (loggingFails) => {
  const onLog = vi.fn(async () => { if (loggingFails) throw new Error("fixture log sink unavailable"); });
  const b = await broker(undefined, true, true, onLog);
  expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("continuing without managed GitHub access"));
  b.activate(run("a"));
  expect(b.ready).toBe(false);
  expect(b.env.PAPERCLIP_GITHUB_BROKER_TOKEN).toBe("");
  const result = await promisify(execFile)(path.join(b.env.PAPERCLIP_GITHUB_LAUNCHER_DIR, "gh"), [], {
    env: { ...process.env, ...b.env, GH_TOKEN: "ambient-must-not-leak" },
  });
  expect(result.stdout).toBe("anonymous");
  expect(b.resolveCredentials).not.toHaveBeenCalled();
});

it("overlaps remote bridge readiness probe with launcher staging to cut post-bridge latency", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-overlap-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const remoteTarget = {
    kind: "remote" as const,
    transport: "sandbox" as const,
    providerKey: "test",
    remoteCwd: root,
    runner: { execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() })) },
    streamRunLogs: false,
  };
  let concurrent = 0;
  let maxConcurrent = 0;
  let markBothActive!: () => void;
  const bothActive = new Promise<void>(resolve => { markBothActive = resolve; });
  let releaseBoth!: () => void;
  const barrier = new Promise<void>(resolve => { releaseBoth = resolve; });

  const stopSpy = vi.fn(async () => undefined);
  const startBridge = vi.fn(async () => ({
    env: { PAPERCLIP_API_URL: "http://127.0.0.1:41234", PAPERCLIP_API_KEY: "bridge-token-1", PAPERCLIP_API_BRIDGE_MODE: "http2_v1" },
    stop: stopSpy,
    markOrderlyCompletion: vi.fn(),
    readRunDisposition: () => ({ failed: false, lossReason: null }),
  }));
  const runProcess = vi.fn(async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    if (concurrent === 2) markBothActive();
    await barrier;
    concurrent--;
    return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() };
  });
  const prepareLaunchers = vi.fn(async (opts: { env: Record<string, string>; broker?: { url: string; token: string } }) => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    if (concurrent === 2) markBothActive();
    await barrier;
    concurrent--;
    return { ...opts.env, PAPERCLIP_GITHUB_LAUNCHER_DIR: path.join(root, "launchers") };
  });

  const accessPromise = createNativeGitHubAccess(
    {
      scope,
      target: remoteTarget,
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      resolveCredentials: vi.fn(async () => ({ status: "available", env: {} })),
    },
    startBridge,
    { prepareLaunchers, runProcess },
  );
  await bothActive;
  releaseBoth();
  const accessHandle = await accessPromise;
  cleanups.push(accessHandle.stop);

  expect(maxConcurrent).toBe(2);
  expect(runProcess).toHaveBeenCalledTimes(1);
  expect(prepareLaunchers).toHaveBeenCalledTimes(1);
  expect(prepareLaunchers.mock.calls[0]![0].broker).toEqual({ url: "http://127.0.0.1:41234", token: "bridge-token-1" });
  expect(accessHandle.ready).toBe(true);
  expect(accessHandle.env.PAPERCLIP_GITHUB_BROKER_URL).toBe("http://127.0.0.1:41234");
  expect(accessHandle.env.PAPERCLIP_GITHUB_BRIDGE_TOKEN).toBe("bridge-token-1");
});

it("drains in-flight launcher staging before overwriting with anonymous launchers when remote probe fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-probe-fail-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const remoteTarget = {
    kind: "remote" as const,
    transport: "sandbox" as const,
    providerKey: "test",
    remoteCwd: root,
    runner: { execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() })) },
    streamRunLogs: false,
  };
  const events: string[] = [];
  let releaseFirstStage!: () => void;
  const firstStageGate = new Promise<void>(resolve => { releaseFirstStage = resolve; });
  let firstStageStarted!: () => void;
  const firstStageReady = new Promise<void>(resolve => { firstStageStarted = resolve; });

  const stopSpy = vi.fn(async () => undefined);
  const startBridge = vi.fn(async () => ({
    env: { PAPERCLIP_API_URL: "http://127.0.0.1:41235", PAPERCLIP_API_KEY: "bridge-token-failed", PAPERCLIP_API_BRIDGE_MODE: "queue_v1" },
    stop: stopSpy,
    markOrderlyCompletion: vi.fn(),
    readRunDisposition: () => ({ failed: false, lossReason: null }),
  }));
  const runProcess = vi.fn(async () => {
    events.push("probe-failed");
    return { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() };
  });
  let stageCall = 0;
  const prepareLaunchers = vi.fn(async (opts: { env: Record<string, string>; broker?: { url: string; token: string } }) => {
    const call = ++stageCall;
    if (call === 1) {
      firstStageStarted();
      await firstStageGate;
      events.push("first-stage-settled");
    } else {
      events.push("anonymous-stage-started");
    }
    return { ...opts.env, PAPERCLIP_GITHUB_LAUNCHER_DIR: path.join(root, "launchers") };
  });

  const accessPromise = createNativeGitHubAccess(
    {
      scope,
      target: remoteTarget,
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      resolveCredentials: vi.fn(async () => ({ status: "available", env: {} })),
    },
    startBridge,
    { prepareLaunchers, runProcess },
  );
  await firstStageReady;
  await new Promise(resolve => setTimeout(resolve, 15));
  expect(events).toEqual(["probe-failed"]);
  releaseFirstStage();

  const accessHandle = await accessPromise;
  cleanups.push(accessHandle.stop);
  expect(events).toEqual(["probe-failed", "first-stage-settled", "anonymous-stage-started"]);
  expect(accessHandle.ready).toBe(false);
  expect(prepareLaunchers).toHaveBeenCalledTimes(2);
  expect(prepareLaunchers.mock.calls[1]![0].broker).toEqual({ url: "", token: "" });
  expect(accessHandle.env.PAPERCLIP_GITHUB_BROKER_TOKEN).toBe("");
  expect(stopSpy).toHaveBeenCalledOnce();
});

it("propagates launcher staging failure when remote bridge probe succeeds and stops the bridge", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "native-github-stage-err-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const remoteTarget = {
    kind: "remote" as const,
    transport: "sandbox" as const,
    providerKey: "test",
    remoteCwd: root,
    runner: { execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() })) },
    streamRunLogs: false,
  };
  const stopSpy = vi.fn(async () => undefined);
  const startBridge = vi.fn(async () => ({
    env: { PAPERCLIP_API_URL: "http://127.0.0.1:41236", PAPERCLIP_API_KEY: "bridge-token-ok", PAPERCLIP_API_BRIDGE_MODE: "http2_v1" },
    stop: stopSpy,
    markOrderlyCompletion: vi.fn(),
    readRunDisposition: () => ({ failed: false, lossReason: null }),
  }));
  const runProcess = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString() }));
  const prepareLaunchers = vi.fn(async () => { throw new Error("launcher_stage_disk_error"); });

  await expect(
    createNativeGitHubAccess(
      {
        scope,
        target: remoteTarget,
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        resolveCredentials: vi.fn(async () => ({ status: "available", env: {} })),
      },
      startBridge,
      { prepareLaunchers, runProcess },
    ),
  ).rejects.toThrow("launcher_stage_disk_error");
  expect(stopSpy).toHaveBeenCalledOnce();
});
