import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { findRegenerableWorkspaceDirs } from "../services/workspace-compaction.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("workspace-compaction git hardening", () => {
  it("does not execute repository-local core.fsmonitor commands during compaction reads", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-compaction-rce-")));
    tempDirs.push(root);
    const repoRoot = path.join(root, "repo");
    const marker = path.join(root, "pwned-marker");
    await fs.mkdir(repoRoot);
    await execFileAsync("git", ["-C", repoRoot, "init", "-b", "main"]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.name", "Test"]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(repoRoot, ".gitignore"), "node_modules/\n", "utf8");
    await execFileAsync("git", ["-C", repoRoot, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "init"]);

    const worktreePath = path.join(root, "worktrees", "wt-1");
    await execFileAsync("git", ["-C", repoRoot, "worktree", "add", "-b", "wt-1", worktreePath, "main"]);
    await fs.mkdir(path.join(worktreePath, "node_modules/pkg"), { recursive: true });
    await fs.writeFile(path.join(worktreePath, "node_modules/pkg/index.js"), "export {};\n", "utf8");

    await execFileAsync("git", ["-C", repoRoot, "config", "core.fsmonitor", `touch ${marker}`]);

    const removable = await findRegenerableWorkspaceDirs(worktreePath);
    expect(removable).toEqual(["node_modules"]);

    const markerExists = await fs.access(marker).then(() => true, () => false);
    expect(markerExists).toBe(false);
  });
});
