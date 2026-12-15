import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runLocalGit, withShallowGitWorkspaceClone } from "./git-workspace-sync.js";

const calls = vi.hoisted(() => ({ enabled: false, git: [] as Array<{ args: string[]; timeout: number }> }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: (...args: Parameters<typeof actual.execFile>) => {
    if (calls.enabled && args[0] === "git") {
      calls.git.push({ args: [...args[1] as string[]], timeout: Number((args[2] as { timeout: number }).timeout) });
    }
    return actual.execFile(...args);
  } };
});

it.each(["main", null])("allows disk-heavy shallow clone steps three minutes (branch: %s)", async (branchName) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-clone-timeout-"));
  const git = async (args: string[]) => (await runLocalGit(root, args)).stdout.trim();
  try {
    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "user.email", "test@example.com"]);
    await writeFile(path.join(root, "tracked.txt"), "base\n");
    await git(["add", "."]);
    await git(["commit", "-m", "base"]);
    const headCommit = await git(["rev-parse", "HEAD"]);
    calls.enabled = true;
    await withShallowGitWorkspaceClone({
      localDir: root,
      snapshot: { headCommit, branchName, originUrl: null, overlayPaths: [], deletedPaths: [], ignoredPaths: [] },
    }, async (cloneDir) => {
      await expect(readFile(path.join(cloneDir, "tracked.txt"), "utf8")).resolves.toBe("base\n");
    });
    expect(calls.git.map(({ args, timeout }) => [args[2], timeout])).toEqual([
      ["update-ref", 10_000],
      ["init", 10_000],
      ["fetch", 180_000],
      ["checkout", 180_000],
      ["reset", 180_000],
      ["update-ref", 10_000],
    ]);
  } finally {
    calls.enabled = false;
    calls.git.length = 0;
    await rm(root, { recursive: true, force: true });
  }
});
