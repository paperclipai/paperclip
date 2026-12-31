import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { remoteStop } = vi.hoisted(() => ({
  remoteStop: vi.fn(async (_signal: NodeJS.Signals, _graceMs: number) => true),
}));

vi.mock("./ssh.js", async () => {
  const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
  return {
    ...actual,
    buildSshSpawnTarget: vi.fn(async () => ({
      command: "ssh",
      args: [],
      stdinPrefix: "",
      cleanup: async () => {},
      remoteStop,
    })),
  };
});

import { buildSshRemoteStopScript, buildSshSpawnTarget } from "./ssh.js";
import { runChildProcess, stopRunningProcess } from "./server-utils.js";

const spec = {
  host: "ssh.example.test", port: 22, username: "ssh-user", remoteCwd: "/tmp", remoteWorkspacePath: "/tmp",
  privateKey: null, knownHosts: null, strictHostKeyChecking: true,
};
const SSH_STDIN_COMMAND = "IFS= read -r b64 || exit 125; cmd=$(printf '%s' \"$b64\" | base64 -d) || exit 125; eval \"$cmd\"";
const FAKE_SSH = '#!/bin/sh\nfor a; do last=$a; done\nexec sh -c "$last"\n';

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const tempDirs: string[] = [];
const savedEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
afterEach(async () => {
  remoteStop.mockClear();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startRemoteRun(home: string, script: string) {
  const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
  const target = await actual.buildSshSpawnTarget({
    spec: { ...spec, remoteCwd: home },
    command: "sh",
    args: ["-c", script],
    env: { FOO: "bar" },
  });
  const remoteScript = Buffer.from(target.stdinPrefix.trim(), "base64").toString("utf8");
  const pidFile = remoteScript.match(/paperclip_pgid_file=("[^"]+")/)?.[1];
  expect(pidFile).toMatch(/paperclip-run-[0-9a-f-]+\.pgid"$/);
  expect(remoteScript).toContain("setsid");
  const env = { ...process.env, HOME: home };
  const child = spawn("sh", ["-c", SSH_STDIN_COMMAND], { env, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    target,
    pidFile: pidFile!,
    pidFilePath: pidFile!.slice(1, -1),
    env,
    child,
    exited,
    output: () => out,
  };
}

describe.skipIf(process.platform === "win32")("SSH remote process-group stop", () => {
  it("runs the remote command in its own process group, keeps stdin, and stops the whole group", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const run = await startRemoteRun(home, "sleep 300 & echo \"bg:$!\"; read -r line; echo \"stdin:$line\"; wait");
    run.child.stdin.end(`${run.target.stdinPrefix}hello from stdin\n`);
    await vi.waitFor(() => expect(run.output()).toContain("stdin:hello from stdin"), { timeout: 5_000 });
    const bgPid = Number(run.output().match(/bg:(\d+)/)?.[1]);
    expect(isAlive(bgPid)).toBe(true);

    const stopped = spawnSync("sh", ["-c", buildSshRemoteStopScript(run.pidFile, "SIGTERM", 1_000)], { env: run.env });
    expect(stopped.status).toBe(0);
    expect(await run.exited).toBe(143);
    await vi.waitFor(() => expect(isAlive(bgPid)).toBe(false), { timeout: 5_000 });
    await expect(stat(run.pidFilePath)).rejects.toThrow();
    expect(spawnSync("sh", ["-c", buildSshRemoteStopScript(run.pidFile, "SIGKILL", 0)], { env: run.env }).status).toBe(0);
    await rm(run.pidFilePath, { force: true });
    await run.target.cleanup();
  });

  it("stops the remote command when a login profile sets TMPDIR without exporting it", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const bin = await tempDir("pc-fake-ssh-");
    const profileTmp = await tempDir("pc-profile-tmp-");
    await writeFile(path.join(home, ".profile"), `TMPDIR=${profileTmp}\n`);
    await writeFile(path.join(bin, "ssh"), FAKE_SSH);
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    process.env.HOME = home;
    delete process.env.TMPDIR;
    const run = await startRemoteRun(home, "echo \"pid:$$\"; exec sleep 300");
    run.child.stdin.end(run.target.stdinPrefix);
    await vi.waitFor(() => expect(run.output()).toContain("pid:"), { timeout: 5_000 });
    const pid = Number(run.output().match(/pid:(\d+)/)?.[1]);
    try {
      await expect(run.target.remoteStop("SIGTERM", 1_000)).resolves.toBe(true);
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
      expect(await run.exited).toBe(143);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await run.target.cleanup();
    }
  });

  it("never starts the remote command when the stop arrives before it registers its group", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const marker = path.join(home, "started");
    const run = await startRemoteRun(home, `touch ${marker}; sleep 300`);
    const early = spawnSync("sh", ["-c", buildSshRemoteStopScript(run.pidFile, "SIGTERM", 1_000)], { env: run.env });
    expect(early.status).toBe(0);
    run.child.stdin.end(run.target.stdinPrefix);
    expect(await run.exited).toBe(143);
    await expect(stat(marker)).rejects.toThrow();
    await expect(stat(run.pidFilePath)).rejects.toThrow();
    await run.target.cleanup();
  });

  it("keeps the group reachable after the main command exits and kills a background command that ignores SIGTERM, over ssh", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const bin = await tempDir("pc-fake-ssh-");
    await writeFile(path.join(bin, "ssh"), FAKE_SSH);
    await chmod(path.join(bin, "ssh"), 0o755);
    const run = await startRemoteRun(
      home,
      "(trap '' TERM; exec sleep 300) >/dev/null 2>&1 & echo \"bg:$!\"",
    );
    run.child.stdin.end(run.target.stdinPrefix);
    expect(await run.exited).toBe(0);
    const bgPid = Number(run.output().match(/bg:(\d+)/)?.[1]);
    expect(isAlive(bgPid)).toBe(true);
    await expect(stat(run.pidFilePath)).resolves.toBeTruthy();

    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    process.env.HOME = home;
    const startedAt = Date.now();
    await expect(run.target.remoteStop("SIGTERM", 1_000)).resolves.toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    await vi.waitFor(() => expect(isAlive(bgPid)).toBe(false), { timeout: 5_000 });
    await expect(stat(run.pidFilePath)).rejects.toThrow();
    await run.target.cleanup();
  });

  it("removes the stop marker left after the run ended and ignores stops after cleanup", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const bin = await tempDir("pc-fake-ssh-");
    const calls = path.join(home, "ssh-calls");
    await writeFile(path.join(bin, "ssh"), `#!/bin/sh\necho call >> ${calls}\n${FAKE_SSH.slice(10)}`);
    await chmod(path.join(bin, "ssh"), 0o755);
    const run = await startRemoteRun(home, "true");
    run.child.stdin.end(run.target.stdinPrefix);
    expect(await run.exited).toBe(0);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    process.env.HOME = home;

    await expect(run.target.remoteStop("SIGTERM", 1_000)).resolves.toBe(true);
    await expect(readFile(run.pidFilePath, "utf8")).resolves.toBe("stopped\n");
    await run.target.cleanup();
    await expect(stat(run.pidFilePath)).rejects.toThrow();
    await expect(run.target.remoteStop("SIGKILL", 0)).resolves.toBe(true);
    await expect(stat(run.pidFilePath)).rejects.toThrow();
    expect((await readFile(calls, "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("waits for a stop still in flight before it removes the marker", async () => {
    const home = await tempDir("pc-ssh-stop-");
    const bin = await tempDir("pc-fake-ssh-");
    await writeFile(
      path.join(bin, "ssh"),
      '#!/bin/sh\nIFS= read -r b64; cmd=$(printf %s "$b64" | base64 -d)\ncase "$cmd" in *"echo stopped"*) sleep 0.5;; esac\neval "$cmd"\n',
    );
    await chmod(path.join(bin, "ssh"), 0o755);
    const run = await startRemoteRun(home, "true");
    run.child.stdin.end(run.target.stdinPrefix);
    expect(await run.exited).toBe(0);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    process.env.HOME = home;

    const stop = run.target.remoteStop("SIGTERM", 1_000);
    await run.target.cleanup();
    await expect(stop).resolves.toBe(true);
    await expect(stat(run.pidFilePath)).rejects.toThrow();
  });

  it("gives the remote stop its grace period plus 15 seconds before it gives up", async () => {
    const bin = await tempDir("pc-fake-ssh-");
    const started = path.join(bin, "started");
    await writeFile(path.join(bin, "ssh"), `#!/bin/sh\ntouch ${started}\nexec sleep 300\n`);
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
    const target = await actual.buildSshSpawnTarget({ spec, command: "true", args: [], env: {} });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const stop = target.remoteStop("SIGTERM", 60_000).finally(() => { settled = true; });
      while (!(await stat(started).then(() => true, () => false))) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(74_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(stop).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reach the remote host on cleanup when no stop ran", async () => {
    const bin = await tempDir("pc-fake-ssh-");
    const calls = path.join(bin, "ssh-calls");
    await writeFile(path.join(bin, "ssh"), `#!/bin/sh\necho call >> ${calls}\n`);
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
    const target = await actual.buildSshSpawnTarget({ spec, command: "true", args: [], env: {} });
    await target.cleanup();
    await expect(stat(calls)).rejects.toThrow();
  });

  it("reports a failed remote stop and still signals the local ssh client", async () => {
    const bin = await tempDir("pc-fake-ssh-");
    await writeFile(path.join(bin, "ssh"), "#!/bin/sh\nexit 255\n");
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
    const target = await actual.buildSshSpawnTarget({ spec, command: "true", args: [], env: {} });
    await expect(target.remoteStop("SIGTERM", 1_000)).resolves.toBe(false);

    const local = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => local.on("exit", (_code, signal) => resolve(signal)));
    await stopRunningProcess(
      { child: local, processGroupId: local.pid!, graceSec: 1, remoteStop: target.remoteStop },
      { signal: "SIGTERM" },
    );
    expect(await exited).toBe("SIGTERM");
    await target.cleanup();
  });

  it("signals the remote target when terminal-result cleanup stops an SSH run", async () => {
    const bin = await tempDir("pc-fake-ssh-");
    await writeFile(path.join(bin, "ssh"), "#!/bin/sh\necho '{\"type\":\"result\"}'\nexec sleep 30\n");
    await chmod(path.join(bin, "ssh"), 0o755);

    const result = await runChildProcess(randomUUID(), "claude", [], {
      cwd: process.cwd(),
      env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
      timeoutSec: 0,
      graceSec: 1,
      onLog: async () => {},
      terminalResultCleanup: { graceMs: 50, hasTerminalResult: ({ stdout }) => stdout.includes('"type":"result"') },
      remoteExecution: spec,
    });

    expect(vi.mocked(buildSshSpawnTarget)).toHaveBeenCalled();
    expect(remoteStop).toHaveBeenCalledWith("SIGTERM", 1_000);
    expect(result.terminalResultCleanup).toMatchObject({ terminalResultSeen: true, stopped: true });
  });

  it("sends the remote SIGKILL when a timed-out SSH run outlives its grace period", async () => {
    const bin = await tempDir("pc-fake-ssh-");
    await writeFile(path.join(bin, "ssh"), "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 0.1; done\n");
    await chmod(path.join(bin, "ssh"), 0o755);

    const result = await runChildProcess(randomUUID(), "claude", [], {
      cwd: process.cwd(),
      env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
      timeoutSec: 1,
      graceSec: 1,
      onLog: async () => {},
      remoteExecution: spec,
    });

    expect(result.timedOut).toBe(true);
    expect(remoteStop.mock.calls.map(([signal]) => signal)).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("stopRunningProcess", () => {
  const child = { pid: undefined, kill: vi.fn() } as never;

  it("gives the remote group at least one second and still stops locally when the remote stop rejects", async () => {
    const failingStop = vi.fn(async () => { throw new Error("ssh failed"); });
    const stopLocal = vi.fn(async () => {});
    await stopRunningProcess({ child, processGroupId: null, graceSec: 0, remoteStop: failingStop }, { stopLocal });
    expect(failingStop).toHaveBeenCalledWith("SIGTERM", 1_000);
    expect(stopLocal).toHaveBeenCalledWith(undefined, 1_000);
  });

  it("sends the remote group its own signal and gives the local stop the caller's signal", async () => {
    const stopLocal = vi.fn(async () => {});
    await stopRunningProcess({ child, processGroupId: null, graceSec: 3, remoteStop }, { signal: "SIGINT", remoteSignal: "SIGTERM", stopLocal });
    expect(remoteStop).toHaveBeenCalledWith("SIGTERM", 3_000);
    expect(stopLocal).toHaveBeenCalledWith("SIGINT", 3_000);
  });
});

describe("buildSshRemoteStopScript", () => {
  it("waits no grace period before SIGKILL and at least one second otherwise", () => {
    expect(buildSshRemoteStopScript("/tmp/f", "SIGKILL", 5_000)).toContain('"$i" -lt 0 ]');
    expect(buildSshRemoteStopScript("/tmp/f", "SIGTERM", 0)).toContain('"$i" -lt 1 ]');
    expect(buildSshRemoteStopScript("/tmp/f", "SIGTERM", 2_500)).toContain('"$i" -lt 3 ]');
  });
});
