import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn() }));
import { runSshCommand } from "./ssh.js";
afterEach(() => vi.resetAllMocks());
it.each(["stdin", "stdout", "stderr"] as const)("rejects an SSH %s pipe reset and terminates its child", async (stream) => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockImplementation(() => {
    setImmediate(() => child[stream].emit("error", Object.assign(new Error("pipe reset"), { code: "ECONNRESET" })));
    return child as unknown as ReturnType<typeof spawn>;
  });
  await expect(runSshCommand({ host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: "/tmp",
    privateKey: null, knownHosts: null, strictHostKeyChecking: true }, "true")).rejects.toThrow("pipe reset");
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
});
