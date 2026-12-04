import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  captureRemoteWorkspaceArchive, remoteWorkspaceCaptureTimeoutMs, restoreRemoteWorkspaceDirectory, type RemoteWorkspaceTarget,
} from "./remote-workspace-transport.js";

const exec = promisify(execFile);
const archive = Buffer.from("captured workspace archive");
let workspace: string;
const captured: Array<Awaited<ReturnType<typeof captureRemoteWorkspaceArchive>>> = [];

beforeEach(async () => {
  workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workspace-capture-deadline-")));
});

afterEach(async () => {
  await Promise.all(captured.splice(0).map(value => value.cleanup()));
  await fs.rm(workspace, { recursive: true, force: true });
});

const isCapture = (input: Parameters<CommandManagedRuntimeRunner["execute"]>[0]) =>
  input.args?.[2]?.endsWith("/archive.cjs") === true;

/**
 * Runs the real helper install (and its size walk) in a child process. The
 * capture itself is the sandbox stage that took longer than five minutes, so it
 * answers like a provider that enforces the requested deadline.
 */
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
  // A fresh repository clone plus its working tree measured about 2.4 GB on
  // staging; its capture took 165 s once and more than 300 s on a later attempt.
  await fs.writeFile(path.join(workspace, "objects.pack"), "");
  await fs.truncate(path.join(workspace, "objects.pack"), 2_400 * 1024 ** 2);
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
  // Paperclip runtime state and reinstallable dependency trees are not
  // captured, so they do not extend the deadline.
  await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
  for (const [directory, file] of [[".paperclip-runtime", "old.pcws"], ["node_modules", "dependency.node"], [".venv", "lib.so"]]) {
    await fs.mkdir(path.join(workspace, directory, "nested"), { recursive: true });
    await fs.writeFile(path.join(workspace, directory, "nested", file), "");
    await fs.truncate(path.join(workspace, directory, "nested", file), 8 * 1024 ** 3);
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
  // The staging workspace: 2.38 GB and 62,163 entries, captured in 165 s when healthy.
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
  // A restore installs the archive helper in the workspace parent, which can
  // hold other workspaces. The capture deadline is not used there, so the
  // install must not walk that tree.
  const remoteCwd = path.join(workspace, "task");
  await fs.writeFile(path.join(workspace, "sibling.pack"), "");
  await fs.truncate(path.join(workspace, "sibling.pack"), 1024 ** 3);
  const archivePath = path.join(workspace, "saved.pcws");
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

  expect(helperOutput).toEqual(["null"]);
});
