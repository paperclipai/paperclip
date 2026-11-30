import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectManagedGitWorktreeBranch } from "../services/workspace-runtime.ts";

const execFileAsync = promisify(execFile);
const WORKTREE_COUNT = 12;

const cleanupDirs: string[] = [];

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function createRepoWithWorktrees(count: number) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-inspect-")));
  cleanupDirs.push(root);
  const repoRoot = path.join(root, "repo");
  await fs.mkdir(repoRoot);
  await git(repoRoot, ["init", "--initial-branch", "main"]);
  await git(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await git(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await git(repoRoot, ["add", "README.md"]);
  await git(repoRoot, ["commit", "-m", "Initial commit"]);
  const worktrees: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const worktreePath = path.join(root, `wt-${index}`);
    await git(repoRoot, ["worktree", "add", "-b", `task-${index}`, worktreePath]);
    worktrees.push(worktreePath);
  }
  return { repoRoot, worktrees };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("inspectManagedGitWorktreeBranch", () => {
  it("resolves registered worktree paths concurrently", async () => {
    const { repoRoot, worktrees } = await createRepoWithWorktrees(WORKTREE_COUNT);
    const realRealpath = fs.realpath.bind(fs);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(fs, "realpath").mockImplementation((async (target: Parameters<typeof fs.realpath>[0]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await realRealpath(target);
      } finally {
        inFlight -= 1;
      }
    }) as typeof fs.realpath);

    const inspection = await inspectManagedGitWorktreeBranch({
      worktreePath: worktrees[WORKTREE_COUNT - 1],
      expectedBranchName: `task-${WORKTREE_COUNT - 1}`,
      repoRoot,
    });

    expect(inspection.valid).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});
