import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { captureRemoteWorkspaceArchive, restoreRemoteWorkspaceDirectory, type RemoteWorkspaceTarget } from "./remote-workspace-transport.js";
import { measureRemoteWorkspaceCaptureSize, remoteWorkspaceCaptureTimeoutMs } from "./remote-workspace-capture-deadline.js";
import { EXCLUDED_DEPENDENCY_MARKERS } from "./remote-workspace-readonly-inventory.js";

const exec = promisify(execFile);
const archive = Buffer.from("captured workspace archive");
let scratch: string;
let workspace: string;
const captured: Array<Awaited<ReturnType<typeof captureRemoteWorkspaceArchive>>> = [];

beforeEach(async () => {
  scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workspace-capture-deadline-")));
  workspace = path.join(scratch, "workspace");
  await fs.mkdir(workspace);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(captured.splice(0).map(value => value.cleanup()));
  await fs.rm(scratch, { recursive: true, force: true });
});

const isCapture = (input: Parameters<CommandManagedRuntimeRunner["execute"]>[0]) =>
  input.args?.[2]?.endsWith("/archive.cjs") === true;

const sparse = async (file: string, bytes: number) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "");
  await fs.truncate(file, bytes);
};

const git = (cwd: string, ...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args],
  { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

const measure = (root = workspace, budgetMs = 15_000) => measureRemoteWorkspaceCaptureSize(root, budgetMs, EXCLUDED_DEPENDENCY_MARKERS);

function sandbox(captureMs: number) {
  const captureTimeouts: number[] = [];
  const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
    const startedAt = new Date().toISOString();
    if (isCapture(input)) {
      captureTimeouts.push(input.timeoutMs ?? 0);
      if ((input.timeoutMs ?? 0) < captureMs) {
        return { stdout: "", stderr: "", exitCode: null, timedOut: true, signal: "SIGKILL", pid: process.pid, startedAt };
      }
      return { stdout: JSON.stringify({ layout: "captured", manifestDigest: "a".repeat(64),
        sha256: createHash("sha256").update(archive).digest("hex"), byteSize: archive.length, entries: 3 }),
      stderr: "", exitCode: 0, timedOut: false, signal: null, pid: process.pid, startedAt };
    }
    const result = await exec(input.command, input.args ?? [], { cwd: input.cwd ?? workspace,
      env: { PATH: process.env.PATH, ...input.env } });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0, timedOut: false, signal: null, pid: process.pid, startedAt };
  });
  const transfer: NonNullable<CommandManagedRuntimeRunner["syncOut"]> = async operations => {
    for (const operation of operations) for (const file of operation.files) await fs.writeFile(file.targetPath, archive, { flag: "wx" });
    return { operations: operations.map(operation => ({ operationId: operation.operationId,
      filesTransferred: operation.files.length, bytesTransferred: archive.length })) };
  };
  const remote: RemoteWorkspaceTarget = { kind: "remote", transport: "sandbox", remoteCwd: workspace,
    runner: { execute, syncIn: transfer, syncOut: transfer } };
  return { remote, captureTimeouts };
}

it("saves a 2.4 GB workspace whose capture takes six minutes", async () => {
  await sparse(path.join(workspace, "objects.pack"), 2_400 * 1024 ** 2);
  await fs.mkdir(path.join(workspace, "src"));
  await fs.writeFile(path.join(workspace, "src", "index.ts"), "export {};\n");
  const { remote, captureTimeouts } = sandbox(360_000);

  const saved = await captureRemoteWorkspaceArchive({ target: remote, remoteCwd: workspace, operationId: randomUUID() });
  captured.push(saved);

  expect(saved.byteSize).toBe(archive.length);
  expect(captureTimeouts).toHaveLength(1);
  expect(captureTimeouts[0]).toBeGreaterThan(360_000);
  expect(captureTimeouts[0]).toBeLessThanOrEqual(30 * 60_000);
});

it("keeps the five-minute capture deadline for a small workspace", async () => {
  await fs.writeFile(path.join(workspace, "README.md"), "small\n");
  await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
  for (const [directory, file] of [[".paperclip-runtime", "old.pcws"], ["node_modules", "dependency.node"], [".venv", "lib.so"]]) {
    await sparse(path.join(workspace, directory!, "nested", file!), 8 * 1024 ** 3);
  }
  await fs.writeFile(path.join(workspace, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
  const { remote, captureTimeouts } = sandbox(360_000);

  await expect(captureRemoteWorkspaceArchive({ target: remote, remoteCwd: workspace, operationId: randomUUID() }))
    .rejects.toThrow("remote_workspace_operation_timed_out: capture (configured timeout 300000ms)");
  expect(captureTimeouts).toEqual([300_000]);
});

it("keeps the capture deadline bounded when the size is unknown, unfinished, or very large", () => {
  expect(remoteWorkspaceCaptureTimeoutMs(null)).toBe(300_000);
  expect(remoteWorkspaceCaptureTimeoutMs({ byteSize: 0, entries: 0, complete: true })).toBe(300_000);
  expect(remoteWorkspaceCaptureTimeoutMs({ byteSize: 1024 ** 2, entries: 1, complete: false })).toBe(30 * 60_000);
  expect(remoteWorkspaceCaptureTimeoutMs({ byteSize: 64 * 1024 ** 3, entries: 10, complete: true })).toBe(30 * 60_000);
  expect(remoteWorkspaceCaptureTimeoutMs({ byteSize: 2_377_395_693, entries: 62_163, complete: true })).toBe(689_163);
});

it("uses the fixed deadline when the helper install reports no usable size", async () => {
  const captureTimeouts: number[] = [];
  const remote: RemoteWorkspaceTarget = { kind: "remote", transport: "sandbox", remoteCwd: "/work", runner: {
    execute: async input => {
      if (isCapture(input)) captureTimeouts.push(input.timeoutMs ?? 0);
      return { stdout: isCapture(input) ? "" : "null", stderr: "", exitCode: 0, timedOut: false, signal: null,
        pid: process.pid, startedAt: new Date().toISOString() };
    },
    syncIn: async () => ({ operations: [] }), syncOut: async () => ({ operations: [] }),
  } };
  await expect(captureRemoteWorkspaceArchive({ target: remote, remoteCwd: "/work", operationId: randomUUID() })).rejects.toThrow();
  expect(captureTimeouts).toEqual([300_000]);
});

it("does not size the workspace parent when a restore installs the helper", async () => {
  const remoteCwd = path.join(workspace, "task");
  await sparse(path.join(workspace, "sibling.pack"), 1024 ** 3);
  const archivePath = path.join(scratch, "saved.pcws");
  await fs.writeFile(archivePath, archive);
  const helperOutput: string[] = [];
  const startedAt = new Date().toISOString();
  const remote: RemoteWorkspaceTarget = { kind: "remote", transport: "sandbox", remoteCwd, runner: {
    execute: async input => {
      if (input.args?.[4]?.endsWith("/archive.cjs")) {
        const result = await exec(input.command, input.args ?? [], { cwd: workspace, env: { PATH: process.env.PATH, ...input.env } });
        helperOutput.push(result.stdout);
        return { stdout: result.stdout, stderr: result.stderr, exitCode: 0, timedOut: false, signal: null, pid: process.pid, startedAt };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, signal: null, pid: process.pid, startedAt };
    },
    syncIn: async operations => ({ operations: operations.map(operation => ({ operationId: operation.operationId,
      filesTransferred: operation.files.length, bytesTransferred: archive.length })) }),
    syncOut: async () => ({ operations: [] }),
  } };

  await restoreRemoteWorkspaceDirectory({ target: remote, remoteCwd, archivePath,
    manifestDigest: "b".repeat(64), restorationIdentity: "c".repeat(64) });

  expect(helperOutput).toEqual([""]);
});

it("counts a dependency directory that Git tracks, as capture does", async () => {
  await git(workspace, "init", "-q");
  await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
  await fs.mkdir(path.join(workspace, ".venv"));
  await fs.writeFile(path.join(workspace, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
  await fs.mkdir(path.join(workspace, "node_modules"));
  await fs.writeFile(path.join(workspace, "node_modules", "untracked.js"), "");
  await git(workspace, "add", "package.json", ".venv/pyvenv.cfg");
  await sparse(path.join(workspace, ".venv", "lib", "model.bin"), 2 * 1024 ** 3);

  const size = await measure();

  expect(size.complete).toBe(true);
  expect(size.byteSize).toBeGreaterThan(2 * 1024 ** 3);
  expect(remoteWorkspaceCaptureTimeoutMs(size)).toBeGreaterThan(300_000);
});

it("uses the maximum deadline when the workspace history is stored outside it", async () => {
  const main = path.join(scratch, "main");
  await fs.mkdir(main);
  await git(main, "init", "-q");
  await fs.writeFile(path.join(main, "README.md"), "main\n");
  await git(main, "add", "README.md");
  await git(main, "commit", "-q", "-m", "initial");
  await fs.rm(workspace, { recursive: true });
  await git(main, "worktree", "add", "-q", workspace);
  const { remote, captureTimeouts } = sandbox(360_000);

  expect((await measure()).complete).toBe(false);
  captured.push(await captureRemoteWorkspaceArchive({ target: remote, remoteCwd: workspace, operationId: randomUUID() }));
  expect(captureTimeouts).toEqual([30 * 60_000]);
});

it("uses the maximum deadline when the repository borrows objects through alternates", async () => {
  await git(workspace, "init", "-q");
  await fs.writeFile(path.join(workspace, ".git", "objects", "info", "alternates"), `${path.join(scratch, "objects")}\n`);

  expect((await measure()).complete).toBe(false);
});

it("sizes submodule history that stays inside the workspace", async () => {
  await git(workspace, "init", "-q");
  await fs.mkdir(path.join(workspace, ".git", "modules", "lib"), { recursive: true });
  await fs.mkdir(path.join(workspace, "lib"));
  await fs.writeFile(path.join(workspace, "lib", ".git"), "gitdir: ../.git/modules/lib\n");
  await sparse(path.join(workspace, ".git", "modules", "lib", "objects", "pack", "pack-1.pack"), 2 * 1024 ** 3);

  const size = await measure();

  expect(size.complete).toBe(true);
  expect(size.byteSize).toBeGreaterThan(2 * 1024 ** 3);
});

it("stops the size walk at its budget even when only empty directories remain", async () => {
  for (let index = 0; index < 200; index++) await fs.mkdir(path.join(workspace, `empty-${index}`));
  let calls = 0;
  vi.spyOn(Date, "now").mockImplementation(() => (calls++ < 250 ? 0 : 20_000));

  const size = await measure(workspace, 15_000);

  expect(size).toEqual({ byteSize: 0, entries: 200, complete: false });
});
