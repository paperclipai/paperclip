import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { readWorkspaceFailureCause } from "./native-runtime/native-run-finalizer.js";
import { readonlyWorkspaceInventoryScript } from "./remote-workspace-readonly-inventory.js";
import { captureReadOnlyWorkspaceArchive, captureRemoteWorkspaceArchive, remoteWorkspaceFailureCause, sandboxProviderFailureLabel, type RemoteWorkspaceTarget } from "./remote-workspace-transport.js";
import { remoteWorkspaceSaveFailure } from "./remote-workspaces.js";

const exec = promisify(execFile);
const DISK_FULL = "remote_workspace_sandbox_disk_full: the sandbox disk is full; free space in the sandbox before saving the workspace";

describe("recorded cause of a failed full-disk read-only capture", () => {
  let scratch: string;
  let workspace: string;
  beforeEach(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "remote-workspace-readonly-cause-")));
    workspace = path.join(scratch, "workspace");
    await fs.mkdir(workspace);
  });
  afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

  // Real sandbox commands, except that the normal capture reports a full disk.
  function target(syncOut?: CommandManagedRuntimeRunner["syncOut"]) {
    const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
      const result = await exec(input.command, input.args ?? [], {
        cwd: input.cwd ?? workspace, timeout: input.timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH, ...input.env },
      }).then(output => ({ ...output, exitCode: 0 }), (error: { code?: number; stdout?: string; stderr?: string }) =>
        ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "", exitCode: typeof error.code === "number" ? error.code : 1 }));
      return { ...result, timedOut: false, signal: null, pid: process.pid, startedAt: new Date().toISOString() };
    });
    execute.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: DISK_FULL, timedOut: false, signal: null,
      pid: process.pid, startedAt: new Date().toISOString() });
    const copy: NonNullable<CommandManagedRuntimeRunner["syncOut"]> = syncOut ?? (async operations => {
      const file = operations[0]!.files[0]!;
      await fs.cp(file.sourcePath, file.targetPath, { recursive: true, verbatimSymlinks: true });
      return { operations: [] };
    });
    const runner: CommandManagedRuntimeRunner = { execute, syncOut: vi.fn(copy), syncIn: copy };
    return { kind: "remote", transport: "sandbox", remoteCwd: workspace, runner } as RemoteWorkspaceTarget;
  }

  const capture = (remote: RemoteWorkspaceTarget) =>
    captureRemoteWorkspaceArchive({ target: remote, remoteCwd: workspace, operationId: randomUUID() }).then(
      () => { throw new Error("expected the capture to fail"); }, (error: Error) => error);

  it("names where the fallback stopped and keeps the disk-full code", async () => {
    await fs.writeFile(path.join(workspace, "saved.txt"), "retained work\n");
    const failure = await capture(target(async operations => {
      const file = operations[0]!.files[0]!;
      await fs.cp(file.sourcePath, file.targetPath, { recursive: true, verbatimSymlinks: true });
      await fs.writeFile(path.join(workspace, "saved.txt"), "newer work\n");
      return { operations: [] };
    }));
    expect(failure.message).toBe(DISK_FULL);
    const cause = remoteWorkspaceFailureCause(failure);
    expect(cause).toBe(`${DISK_FULL}; remote_workspace_readonly_capture_failed: stage=verify reason=source_changed transport=provider_error`);
    expect(remoteWorkspaceSaveFailure(failure)).toEqual({ code: "remote_workspace_sandbox_disk_full", cause });
    expect(readWorkspaceFailureCause(cause)).toBe(cause);
  });

  it("names a linked worktree refusal from the sandbox inventory before any transfer", async () => {
    await fs.writeFile(path.join(workspace, ".git"), "gitdir: /elsewhere/.git/worktrees/task\n");
    await fs.writeFile(path.join(workspace, "saved.txt"), "retained work\n");
    const remote = target();
    const failure = await capture(remote);
    expect(remoteWorkspaceFailureCause(failure))
      .toBe(`${DISK_FULL}; remote_workspace_readonly_capture_failed: stage=inspect reason=unsafe_source transport=provider_error`);
    expect(remote.runner!.syncOut).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("names an unreadable source file by errno only", async () => {
    const secret = path.join(workspace, "SYNTHETIC_PRIVATE_NAME.txt");
    await fs.writeFile(secret, "retained work\n"); await fs.chmod(secret, 0o000);
    try {
      await expect(exec(process.execPath, ["-e", readonlyWorkspaceInventoryScript(), workspace], { timeout: 3000 }))
        .rejects.toMatchObject({ code: 1, stderr: "remote_workspace_readonly_capture_fs_eacces" });
      const cause = remoteWorkspaceFailureCause(await capture(target()));
      expect(cause).toMatch(/^remote_workspace_sandbox_disk_full: .*; remote_workspace_readonly_capture_failed: stage=inspect reason=fs_eacces transport=[a-z_]+$/);
      expect(cause).not.toMatch(/SYNTHETIC|PRIVATE/);
    } finally { await fs.chmod(secret, 0o600); }
  });

  it.skipIf(process.platform === "win32")("names a sandbox Git storage guard refusal from the inventory before any transfer", async () => {
    const realGit = path.join((await exec("git", ["--exec-path"])).stdout.trim(), "git");
    await exec(realGit, ["-C", workspace, "init", "-q"]);
    await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
    await fs.mkdir(path.join(workspace, "node_modules"));
    const bin = path.join(scratch, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "git"), [
      "#!/bin/sh",
      "for arg in \"$@\"; do case \"$arg\" in ls-files)",
      "  echo \"paperclip_git_storage_limit: The sandbox has too little free disk space or too few free inodes; Git did not start.\" >&2; exit 75;;",
      "esac; done",
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      const remote = target();
      expect(remoteWorkspaceFailureCause(await capture(remote)))
        .toBe(`${DISK_FULL}; remote_workspace_readonly_capture_failed: stage=inspect reason=git_storage_limit transport=provider_error`);
      expect(remote.runner!.syncOut).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("does not attach a cause outside the fallback grammar", () => {
    const failure = new Error(DISK_FULL, { cause: new Error("remote_workspace_readonly_capture_failed: stage=inspect reason=x /private/path") });
    expect(remoteWorkspaceFailureCause(failure)).toBe(DISK_FULL);
  });

  it("labels stopped sandbox container-IP 400 errors as sandbox_not_running", () => {
    const error = Object.assign(
      new Error("bad request: failed to resolve container IP after 3 attempts: no IP address found. Is the Sandbox started?"),
      { status: 400 },
    );
    expect(sandboxProviderFailureLabel(error)).toEqual({
      label: "sandbox_not_running",
      code: null,
      status: 400,
    });
  });

  it("retries transient stage=verify inspect timeouts without discarding or re-transferring the archive", async () => {
    await fs.writeFile(path.join(workspace, "saved.txt"), "retained work\n");
    const runReal: CommandManagedRuntimeRunner["execute"] = async input => {
      const result = await exec(input.command, input.args ?? [], {
        cwd: input.cwd ?? workspace, timeout: input.timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH, ...input.env },
      }).then(output => ({ ...output, exitCode: 0 }), (error: { code?: number; stdout?: string; stderr?: string }) =>
        ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "", exitCode: typeof error.code === "number" ? error.code : 1 }));
      return { ...result, timedOut: false, signal: null, pid: process.pid, startedAt: new Date().toISOString() };
    };
    let inspectCalls = 0;
    const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
      inspectCalls += 1;
      // Call 1: pre-transfer inspect (succeeds)
      // Call 2: pre-archive verify inspect (transient timeout -> retry succeeds on call 3)
      // Call 4: post-archive verify inspect (transient ABORT_ERR timeout -> retry succeeds on call 5)
      if (inspectCalls === 2) {
        return { stdout: "", stderr: "", exitCode: null, signal: "SIGKILL", timedOut: true, pid: process.pid, startedAt: new Date().toISOString() };
      }
      if (inspectCalls === 4) {
        const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError", code: "ABORT_ERR" });
        throw timeoutErr;
      }
      return runReal(input);
    });
    const syncOut = vi.fn<NonNullable<CommandManagedRuntimeRunner["syncOut"]>>(async operations => {
      const file = operations[0]!.files[0]!;
      await fs.cp(file.sourcePath, file.targetPath, { recursive: true, verbatimSymlinks: true });
      return { operations: [] };
    });
    const remote = { kind: "remote", transport: "sandbox", remoteCwd: workspace, runner: { execute, syncOut, syncIn: syncOut } } as RemoteWorkspaceTarget;
    const captured = await captureReadOnlyWorkspaceArchive({
      target: remote,
      remoteCwd: workspace,
      operationId: randomUUID(),
    });
    try {
      expect(syncOut).toHaveBeenCalledTimes(1);
      expect(inspectCalls).toBe(5);
      expect(captured.byteSize).toBeGreaterThan(0);
    } finally {
      await captured.cleanup();
    }
  });

  it("fails with stage=verify reason=timed_out once bounded verify retries are exhausted", async () => {
    await fs.writeFile(path.join(workspace, "saved.txt"), "retained work\n");
    const runReal: CommandManagedRuntimeRunner["execute"] = async input => {
      const result = await exec(input.command, input.args ?? [], {
        cwd: input.cwd ?? workspace, timeout: input.timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH, ...input.env },
      }).then(output => ({ ...output, exitCode: 0 }), (error: { code?: number; stdout?: string; stderr?: string }) =>
        ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "", exitCode: typeof error.code === "number" ? error.code : 1 }));
      return { ...result, timedOut: false, signal: null, pid: process.pid, startedAt: new Date().toISOString() };
    };
    let inspectCalls = 0;
    const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
      inspectCalls += 1;
      if (inspectCalls >= 2) {
        return { stdout: "", stderr: "", exitCode: null, signal: "SIGKILL", timedOut: true, pid: process.pid, startedAt: new Date().toISOString() };
      }
      return runReal(input);
    });
    const syncOut = vi.fn<NonNullable<CommandManagedRuntimeRunner["syncOut"]>>(async operations => {
      const file = operations[0]!.files[0]!;
      await fs.cp(file.sourcePath, file.targetPath, { recursive: true, verbatimSymlinks: true });
      return { operations: [] };
    });
    const remote = { kind: "remote", transport: "sandbox", remoteCwd: workspace, runner: { execute, syncOut, syncIn: syncOut } } as RemoteWorkspaceTarget;
    await expect(captureReadOnlyWorkspaceArchive({
      target: remote,
      remoteCwd: workspace,
      operationId: randomUUID(),
    })).rejects.toThrow(/remote_workspace_readonly_capture_failed: stage=verify reason=timed_out transport=transport_timeout/);
    expect(syncOut).toHaveBeenCalledTimes(1);
    expect(inspectCalls).toBe(4);
  });
});
