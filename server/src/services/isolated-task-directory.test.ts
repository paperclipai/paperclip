import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { materializeIsolatedTaskDirectory, shouldUseIsolatedTaskDirectory } from "./isolated-task-directory.js";
import { prepareSandboxManagedRuntime, type SandboxManagedRuntimeClient, type SandboxSyncOperation } from "@paperclipai/adapter-utils/sandbox-managed-runtime";

const execFile = promisify(execFileCallback);

const policy = {
  trustPreset: "low_trust_review",
  environmentDriver: "sandbox",
  mode: "isolated_workspace",
  hasProjectWorkspace: false,
  projectWorkspaceId: null,
  workspaceStrategies: [undefined, null, {}],
};

describe("repository-free workspace selection", () => {
  it("selects a private directory for low-trust sandbox and paperclip_runner plugin tasks without a repository", () => {
    expect(shouldUseIsolatedTaskDirectory(policy)).toBe(true);
    expect(shouldUseIsolatedTaskDirectory({ ...policy, environmentDriver: "plugin", adapterType: "paperclip_runner" })).toBe(true);
    expect(shouldUseIsolatedTaskDirectory({ ...policy, hasSelectedExecutionWorkspace: true })).toBe(true);
    expect(shouldUseIsolatedTaskDirectory({ ...policy, environmentDriver: "plugin", adapterType: "paperclip_runner", hasSelectedExecutionWorkspace: true })).toBe(true);
  });

  it.each([
    { trustPreset: "standard", environmentDriver: "local" },
    { trustPreset: "standard", environmentDriver: null },
    { trustPreset: "standard", environmentDriver: "sandbox" },
    { trustPreset: "standard", environmentDriver: "plugin" },
  ])("selects a private directory for standard repository-free tasks: %j", (override) => {
    expect(shouldUseIsolatedTaskDirectory({ ...policy, ...override })).toBe(true);
  });

  it.each([
    { trustPreset: "low_trust_review", environmentDriver: "local" },
    { trustPreset: "low_trust_review", environmentDriver: "plugin" },
    { trustPreset: "low_trust_review", environmentDriver: "plugin", adapterType: "claude_local" },
    { trustPreset: "low_trust_review", environmentDriver: "ssh" },
    { trustPreset: "low_trust_review", environmentDriver: null },
    { trustPreset: "denied", environmentDriver: "sandbox" },
    { environmentDriver: "ssh" },
    { trustPreset: "standard", environmentDriver: "ssh" },
    { mode: "shared_workspace" },
    { hasProjectWorkspace: true },
    { projectWorkspaceId: "workspace-1" },
    { trustPreset: "standard", environmentDriver: "local", hasSelectedExecutionWorkspace: true },
    { trustPreset: "standard", environmentDriver: "sandbox", hasSelectedExecutionWorkspace: true },
    { trustPreset: "standard", environmentDriver: "plugin", hasSelectedExecutionWorkspace: true },
    { workspaceStrategies: [{ type: "git_worktree" }] },
    { workspaceStrategies: [{ existingBranch: "main" }] },
    { workspaceStrategies: [{ provisionCommand: "setup" }] },
  ])("preserves configured workspace requirements: %j", (override) => {
    expect(shouldUseIsolatedTaskDirectory({ ...policy, ...override })).toBe(false);
  });
});

describe("isolated task directories", () => {
  let root: string | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function setup() {
    root = await mkdtemp(path.join(os.tmpdir(), "paperclip-isolated-task-"));
    vi.stubEnv("PAPERCLIP_HOME", root);
    return { companyId: "company-1", issueId: "issue-1" };
  }

  it("retains a task's files across turns without sharing them with another task or company", async () => {
    const identity = await setup();
    const cwd = await materializeIsolatedTaskDirectory(identity);
    await writeFile(path.join(cwd, "notes.txt"), "private task output");
    expect(await materializeIsolatedTaskDirectory(identity)).toBe(cwd);
    expect(await readFile(path.join(cwd, "notes.txt"), "utf8")).toBe("private task output");
    for (const other of [{ issueId: "issue-2" }, { companyId: "company-2" }]) {
      const otherCwd = await materializeIsolatedTaskDirectory({ ...identity, ...other });
      expect(otherCwd).not.toBe(cwd);
      expect(otherCwd.startsWith(`${cwd}${path.sep}`)).toBe(false);
      expect(await readdir(otherCwd)).toEqual([]);
    }
  });

  it("rejects a symlink to another task's directory", async () => {
    const identity = await setup();
    const cwd = await materializeIsolatedTaskDirectory(identity);
    await symlink(cwd, path.join(path.dirname(cwd), "issue-2"));
    await expect(materializeIsolatedTaskDirectory({ ...identity, issueId: "issue-2" }))
      .rejects.toThrow("not a private directory");
  });

  it("reuses only the exact private task directory, including a prior fresh attempt", async () => {
    const identity = await setup();
    for (const attemptId of [undefined, "previous-attempt"]) {
      const cwd = await materializeIsolatedTaskDirectory({ ...identity, attemptId });
      await writeFile(path.join(cwd, "saved.txt"), "preserved");
      expect(await materializeIsolatedTaskDirectory({ ...identity, reuseCwd: cwd })).toBe(cwd);
      expect(await readFile(path.join(cwd, "saved.txt"), "utf8")).toBe("preserved");
    }
  });

  it.each(["other-company", "other-issue", "outside", "traversal", "missing", "symlink"])(
    "does not admit or recreate a reused task directory with %s binding", async change => {
      const identity = await setup();
      const cwd = await materializeIsolatedTaskDirectory({ ...identity, attemptId: "prior-attempt" });
      await writeFile(path.join(cwd, "saved.txt"), "preserved");
      let reuseCwd = cwd;
      if (change === "other-company") reuseCwd = cwd.replace(identity.companyId, "other-company");
      if (change === "other-issue") reuseCwd = cwd.replace(identity.issueId, "other-issue");
      if (change === "outside") reuseCwd = path.dirname(path.dirname(cwd));
      if (change === "traversal") reuseCwd = `${cwd}/../prior-attempt`;
      if (change === "missing") reuseCwd = path.join(path.dirname(cwd), "missing-attempt");
      if (change === "symlink") {
        reuseCwd = path.join(path.dirname(cwd), "linked-attempt");
        await symlink(cwd, reuseCwd);
      }
      await expect(materializeIsolatedTaskDirectory({ ...identity, reuseCwd })).rejects.toThrow();
      if (change === "missing") await expect(readFile(path.join(reuseCwd, "saved.txt"))).rejects.toThrow();
      expect(await readFile(path.join(cwd, "saved.txt"), "utf8")).toBe("preserved");
    },
  );

  it("round-trips sandbox output into the task directory and stages it on the next turn", async () => {
    const identity = await setup();
    const cwd = await materializeIsolatedTaskDirectory(identity);
    const windows = process.platform === "win32";
    const shell = windows ? (await execFile("git", ["var", "GIT_SHELL_PATH"])).stdout.trim() : "sh";
    const run = async (command: string) => {
      await execFile(shell, ["-c", windows ? `PATH=/usr/bin:$PATH\n${command}` : command]);
    };
    const remoteRoot = windows ? (await execFile(shell, ["-c", "pwd"], { cwd: root! })).stdout.trim() : root!;
    const local = (file: string) => windows && file.startsWith(remoteRoot + "/")
      ? path.join(root!, path.posix.relative(remoteRoot, file))
      : file;
    // Only provider I/O is emulated. Production archive, ignore, sync-back and
    // merge logic runs against distinct host and remote filesystem roots.
    const transfer = async (operations: SandboxSyncOperation[]) => ({
      operations: await Promise.all(operations.map(async (operation) => {
        for (const file of operation.files) {
          await mkdir(path.dirname(local(file.targetPath)), { recursive: true });
          await cp(local(file.sourcePath), local(file.targetPath), { recursive: true, dereference: file.followSymlinks ?? false });
        }
        for (const command of operation.postUploadCommands ?? []) {
          await run(command.command);
        }
        return { operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred: 0 };
      })),
    });
    const client: SandboxManagedRuntimeClient = {
      makeDir: async (target) => { await mkdir(local(target), { recursive: true }); },
      writeFile: async (target, bytes) => { await writeFile(local(target), Buffer.from(bytes)); },
      readFile: async (target) => readFile(local(target)),
      listFiles: async (target) => readdir(local(target)),
      remove: async (target) => { await rm(local(target), { recursive: true, force: true }); },
      run,
      syncIn: transfer,
      syncOut: transfer,
    };
    for (let turn = 0; turn < 2; turn += 1) {
      const remoteCwd = path.posix.join(remoteRoot, `sandbox-${turn}`);
      const result = path.join(local(remoteCwd), "result.txt");
      const runtime = await prepareSandboxManagedRuntime({
        spec: { transport: "sandbox", provider: "test", sandboxId: `turn-${turn}`, remoteCwd, timeoutMs: 30_000, apiKey: null },
        adapterKey: "test",
        client,
        workspaceLocalDir: cwd,
      });
      if (turn === 0) {
        await writeFile(result, "created in sandbox");
      } else {
        expect(await readFile(result, "utf8")).toBe("created in sandbox");
        await writeFile(result, "continued in a new sandbox");
      }
      await runtime.restoreWorkspace();
    }
    expect(await readFile(path.join(cwd, "result.txt"), "utf8")).toBe("continued in a new sandbox");
    const other = await materializeIsolatedTaskDirectory({ ...identity, issueId: "issue-2" });
    expect(await readdir(other)).toEqual([]);
  });

  it("rejects path traversal identities", async () => {
    const identity = await setup();
    await expect(materializeIsolatedTaskDirectory({ ...identity, issueId: "../outside" }))
      .rejects.toThrow("Invalid isolated task workspace identity");
  });
});
