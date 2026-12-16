import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { syncDirectoryFromSsh } from "./ssh.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

it.each([false, true])("rejects a closed tar stdin and stops both transfer children, progress=%s", async progress => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ssh-download-pipe-"));
  const children: Array<ReturnType<typeof spawn>> = [];
  vi.mocked(spawn).mockImplementation((file, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    if (file === "ssh" && args?.at(-1)?.includes("base64")) {
      setImmediate(() => child.emit("close", 0));
      return child as unknown as ReturnType<typeof spawn>;
    }
    children.push(child as unknown as ReturnType<typeof spawn>);
    if (file === "tar") setImmediate(() => child.stdin.emit("error", Object.assign(new Error("closed input"), { code: "EPIPE" })));
    return child as unknown as ReturnType<typeof spawn>;
  });
  try {
    await expect(syncDirectoryFromSsh({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteWorkspacePath: "/work", remoteCwd: "/work",
        privateKey: null, knownHosts: null, strictHostKeyChecking: true },
      remoteDir: "/work", localDir: root, ...(progress ? { onProgress: async () => {} } : {}),
    })).rejects.toMatchObject({ code: "EPIPE" });
    expect(children).toHaveLength(2);
    for (const child of children) expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
