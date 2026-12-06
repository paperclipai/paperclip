import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { RemoteWorkspaceTarget } from "./remote-workspace-transport.js";
import { reclaimManagedSandboxCaches } from "./sandbox-cache-reclaim.js";

const exec = promisify(execFile);

describe("reclaimManagedSandboxCaches", () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-cache-reclaim-")));
    workspace = path.join(scratch, "workspace");
    await fs.mkdir(workspace, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  function sandboxTarget(transport: "sandbox" | "ssh" = "sandbox"): RemoteWorkspaceTarget {
    const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
      const result = await exec(input.command, input.args ?? [], {
        cwd: input.cwd ?? workspace,
        timeout: input.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: path.join(scratch, "no-home"), ...input.env },
      }).then(
        output => ({ ...output, exitCode: 0 }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
          exitCode: typeof error.code === "number" ? error.code : 1,
        }),
      );
      return { ...result, timedOut: false, signal: null, pid: process.pid, startedAt: new Date().toISOString() };
    });
    const runner: CommandManagedRuntimeRunner = {
      execute,
      syncOut: vi.fn(),
      syncIn: vi.fn(),
    };
    return { kind: "remote", transport, remoteCwd: workspace, runner } as unknown as RemoteWorkspaceTarget;
  }

  it("is a no-op outside managed sandboxes", async () => {
    const target = sandboxTarget("ssh");
    const result = await reclaimManagedSandboxCaches({ target, assertOwned: async () => undefined });
    expect(result).toEqual({ changed: false, confirmed: true, removedPaths: [] });
    expect(target.runner!.execute).not.toHaveBeenCalled();
  });

  it("reclaims untracked node_modules and Python venvs while preserving tracked files and .git", async () => {
    await exec("git", ["-C", workspace, "init", "--initial-branch=main"]);
    await exec("git", ["-C", workspace, "config", "user.email", "test@example.com"]);
    await exec("git", ["-C", workspace, "config", "user.name", "Test"]);
    await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
    await fs.writeFile(path.join(workspace, "saved.txt"), "keep me\n");
    await fs.mkdir(path.join(workspace, "tracked-venv"), { recursive: true });
    await fs.writeFile(path.join(workspace, "tracked-venv", "pyvenv.cfg"), "home = /usr/bin\n");
    await fs.writeFile(path.join(workspace, "tracked-venv", "data.txt"), "tracked\n");
    await exec("git", ["-C", workspace, "add", "package.json", "saved.txt", "tracked-venv"]);
    await exec("git", ["-C", workspace, "commit", "-m", "initial"]);

    // Untracked dependency directories eligible for reclamation.
    await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(workspace, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await fs.mkdir(path.join(workspace, ".venv", "bin"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");

    const result = await reclaimManagedSandboxCaches({
      target: sandboxTarget("sandbox"),
      assertOwned: async () => undefined,
    });

    expect(result.confirmed).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.removedPaths.sort()).toEqual([".venv", "node_modules"]);
    await expect(fs.access(path.join(workspace, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(workspace, ".venv"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace, "saved.txt"), "utf8")).toBe("keep me\n");
    expect(await fs.readFile(path.join(workspace, "tracked-venv", "data.txt"), "utf8")).toBe("tracked\n");
  });

  it("reports unconfirmed when the sandbox command fails or times out", async () => {
    const target = sandboxTarget("sandbox");
    vi.mocked(target.runner!.execute).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "managed_sandbox_cache_reclaim_failed",
      timedOut: false,
      signal: null,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    const result = await reclaimManagedSandboxCaches({ target, assertOwned: async () => undefined });
    expect(result).toEqual({ changed: false, confirmed: false, removedPaths: [] });
  });
});
