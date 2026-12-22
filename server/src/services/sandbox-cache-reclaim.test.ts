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
  let homeDir: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-cache-reclaim-")));
    homeDir = path.join(scratch, "fake-home");
    workspace = path.join(scratch, "workspace");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  function sandboxTarget(transport: "sandbox" | "ssh" = "sandbox", homeOverride = homeDir): RemoteWorkspaceTarget {
    const execute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async input => {
      const result = await exec(input.command, input.args ?? [], {
        cwd: input.cwd ?? workspace,
        timeout: input.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: homeOverride, ...input.env },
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

  it("reclaims package-manager caches under $HOME while refusing symlinked cache ancestors", async () => {
    // Real caches under $HOME.
    await fs.mkdir(path.join(homeDir, ".pnpm-store", "v3"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".pnpm-store", "v3", "blob"), "cached\n");
    await fs.mkdir(path.join(homeDir, ".npm", "_cacache"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".npm", "_cacache", "index"), "cached\n");
    await fs.mkdir(path.join(homeDir, ".cargo", "registry", "cache"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".cargo", "registry", "cache", "crate"), "cached\n");

    // Symlinked ancestor: ~/.cache -> workspace (which has an `npm` directory with user files).
    await fs.mkdir(path.join(workspace, "npm"), { recursive: true });
    await fs.writeFile(path.join(workspace, "npm", "user-file.ts"), "export const keep = true;\n");
    await fs.symlink(workspace, path.join(homeDir, ".cache"));

    const result = await reclaimManagedSandboxCaches({
      target: sandboxTarget("sandbox"),
      assertOwned: async () => undefined,
      homePrefixAllowlist: [homeDir],
    });

    expect(result.confirmed).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.removedPaths.sort()).toEqual([
      "~/.cargo/registry/cache",
      "~/.npm/_cacache",
      "~/.pnpm-store",
    ]);
    await expect(fs.access(path.join(homeDir, ".pnpm-store"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(homeDir, ".npm", "_cacache"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(homeDir, ".cargo", "registry", "cache"))).rejects.toMatchObject({ code: "ENOENT" });
    // Symlinked ancestor must NEVER delete workspace/npm.
    expect(await fs.readFile(path.join(workspace, "npm", "user-file.ts"), "utf8")).toBe("export const keep = true;\n");
  });

  it("reclaims $HOME caches when the workspace is nested inside $HOME (Daytona layout)", async () => {
    const nestedWorkspace = path.join(homeDir, "paperclip-workspace", ".paperclip-workspaces", "ws-1");
    await fs.mkdir(nestedWorkspace, { recursive: true });
    await fs.writeFile(path.join(nestedWorkspace, "work.txt"), "keep workspace\n");
    await fs.mkdir(path.join(homeDir, ".npm", "_cacache"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".npm", "_cacache", "entry"), "cached\n");
    await fs.mkdir(path.join(homeDir, ".pnpm-store", "v3"), { recursive: true });
    await fs.writeFile(path.join(homeDir, ".pnpm-store", "v3", "pkg"), "cached\n");

    const baseTarget = sandboxTarget("sandbox");
    const nestedTarget = { ...baseTarget, remoteCwd: nestedWorkspace } as RemoteWorkspaceTarget;
    const result = await reclaimManagedSandboxCaches({
      target: nestedTarget,
      assertOwned: async () => undefined,
      homePrefixAllowlist: [homeDir],
    });

    expect(result.confirmed).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.removedPaths.sort()).toEqual(["~/.npm/_cacache", "~/.pnpm-store"]);
    await expect(fs.access(path.join(homeDir, ".npm", "_cacache"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(homeDir, ".pnpm-store"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(nestedWorkspace, "work.txt"), "utf8")).toBe("keep workspace\n");
  });

  it("reclaims untracked node_modules and Python venvs while preserving tracked files, .git, and nested repo tracked files", async () => {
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

    // Nested git repo untracked by outer repo, whose own node_modules IS tracked by the nested repo.
    const nested = path.join(workspace, "nested-checkout");
    await fs.mkdir(path.join(nested, "node_modules", "vendored"), { recursive: true });
    await fs.writeFile(path.join(nested, "package.json"), "{}\n");
    await fs.writeFile(path.join(nested, "node_modules", "vendored", "keep.js"), "module.exports = 'keep';\n");
    await exec("git", ["-C", nested, "init", "--initial-branch=main"]);
    await exec("git", ["-C", nested, "config", "user.email", "test@example.com"]);
    await exec("git", ["-C", nested, "config", "user.name", "Test"]);
    await exec("git", ["-C", nested, "add", "package.json", "node_modules"]);
    await exec("git", ["-C", nested, "commit", "-m", "track vendored deps"]);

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
    // Nested repo's tracked node_modules MUST survive.
    expect(await fs.readFile(path.join(nested, "node_modules", "vendored", "keep.js"), "utf8")).toBe("module.exports = 'keep';\n");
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
