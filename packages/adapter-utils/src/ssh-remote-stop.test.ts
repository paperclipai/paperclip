import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { remoteSignal } = vi.hoisted(() => ({ remoteSignal: vi.fn(async () => true) }));

vi.mock("./ssh.js", async () => {
  const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
  return {
    ...actual,
    buildSshSpawnTarget: vi.fn(async () => ({
      command: "ssh",
      args: [],
      stdinPrefix: "",
      cleanup: async () => {},
      remoteSignal,
    })),
  };
});

import { buildSshRemoteSignalScript, buildSshSpawnTarget } from "./ssh.js";
import { runChildProcess } from "./server-utils.js";

const spec = {
  host: "ssh.example.test", port: 22, username: "ssh-user", remoteCwd: "/tmp", remoteWorkspacePath: "/tmp",
  privateKey: null, knownHosts: null, strictHostKeyChecking: true,
};
const SSH_STDIN_COMMAND = "IFS= read -r b64 || exit 125; cmd=$(printf '%s' \"$b64\" | base64 -d) || exit 125; eval \"$cmd\"";

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const tempDirs: string[] = [];
afterEach(async () => {
  remoteSignal.mockClear();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("SSH remote process-group stop", () => {
  it("runs the remote command in its own process group, keeps stdin, and stops the whole group", async () => {
    const actual = await vi.importActual<typeof import("./ssh.js")>("./ssh.js");
    const home = await mkdtemp(path.join(os.tmpdir(), "pc-ssh-stop-"));
    tempDirs.push(home);
    const target = await actual.buildSshSpawnTarget({
      spec: { ...spec, remoteCwd: home },
      command: "sh",
      args: ["-c", "sleep 300 & echo \"bg:$!\"; read -r line; echo \"stdin:$line\"; wait"],
      env: { FOO: "bar" },
    });
    await target.cleanup();
    const script = Buffer.from(target.stdinPrefix.trim(), "base64").toString("utf8");
    const pidFile = script.match(/paperclip_pgid_file=("[^"]+")/)?.[1];
    expect(pidFile).toMatch(/paperclip-run-[0-9a-f-]+\.pgid"$/);
    expect(script).toContain("setsid");

    const env = { ...process.env, HOME: home, TMPDIR: home };
    const child = spawn("sh", ["-c", SSH_STDIN_COMMAND], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stdin.end(`${target.stdinPrefix}hello from stdin\n`);
    const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    await vi.waitFor(() => expect(out).toContain("stdin:hello from stdin"), { timeout: 5_000 });
    const bgPid = Number(out.match(/bg:(\d+)/)?.[1]);
    expect(isAlive(bgPid)).toBe(true);

    const stopped = spawnSync("sh", ["-c", buildSshRemoteSignalScript(pidFile!, "SIGTERM")], { env });
    expect(stopped.status).toBe(0);
    expect(await exited).toBe(143);
    await vi.waitFor(() => expect(isAlive(bgPid)).toBe(false), { timeout: 5_000 });
    await expect(stat(pidFile!.slice(1, -1).replace("${TMPDIR:-/tmp}", home))).rejects.toThrow();
    expect(spawnSync("sh", ["-c", buildSshRemoteSignalScript(pidFile!, "SIGKILL")], { env }).status).toBe(0);
  });

  it("signals the remote target when terminal-result cleanup stops an SSH run", async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "pc-fake-ssh-"));
    tempDirs.push(bin);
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
    expect(remoteSignal).toHaveBeenCalledWith("SIGTERM");
    expect(result.terminalResultCleanup).toMatchObject({ terminalResultSeen: true, stopped: true });
  });
});
